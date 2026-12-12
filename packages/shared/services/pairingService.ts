import { io, Socket } from 'socket.io-client';
import { BRIDGE_SERVER_URL } from '../config/bridgeConfig';
import { Account } from '../types';
import { AccountRef, SyncSummary } from '../utils/accountSync';
import {
    decryptMessage,
    deriveSharedSecret,
    encryptMessage,
    exportKeyToBase64,
    generateEncryptionKeys,
    importKeyFromBase64
} from './cryptoService';

// Pairing links the extension and the phone through the relay to exchange accounts.
//
// 1. The extension shows a QR code with a session id and its public key.
// 2. The phone scans it, derives the shared key from that public key and joins the
//    session. Because the key came from the screen, the relay cannot read or forge
//    the phone's messages.
// 3. The phone sends the extension's password, encrypted. The extension tries every key
//    announced in the session; the one that decrypts a correct password is the phone,
//    and every later message must use it.
// 4. The extension sends its accounts; the phone compares, asks the user, and sends
//    back the changes for the extension, which applies them and confirms.
//
// The relay events are the existing ones: bridge_join, bridge_signer_ready,
// bridge_validate_pin (password), bridge_sync_accounts (accounts), bridge_request
// (changes) and bridge_response (replies).

const QR_PREFIX = 'gravity:pair:1:';
const MAX_PHONE_KEYS = 8;
const MAX_PASSWORD_ATTEMPTS = 5;
const REPLY_TIMEOUT_MS = 20000;

type PairMessage =
    | { type: 'password'; password: string }
    | { type: 'password_rejected'; attemptsLeft: number }
    | { type: 'accounts'; accounts: Account[] }
    | { type: 'changes'; upsert: Account[]; remove: AccountRef[]; summary: SyncSummary }
    | { type: 'applied' }
    | { type: 'apply_failed'; error: string };

export type ExtensionPairingStatus =
    | { state: 'waiting' }
    | { state: 'wrong_password'; attemptsLeft: number }
    | { state: 'locked_out' }
    | { state: 'reviewing' }
    | { state: 'done'; summary: SyncSummary }
    | { state: 'error'; message: string };

export class PasswordRejectedError extends Error {
    constructor(public attemptsLeft: number) {
        super('Wrong password');
    }
}

function randomSessionId() {
    const bytes = window.crypto.getRandomValues(new Uint8Array(12));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

abstract class PairingSession {
    protected socket: Socket | null = null;
    protected sessionId = '';
    protected keyPair: CryptoKeyPair | null = null;
    protected publicKeyB64 = '';
    // The key shared with the other device once it is known.
    protected sharedKey: CryptoKey | null = null;

    protected connect() {
        this.socket = io(BRIDGE_SERVER_URL, {
            transports: ['polling', 'websocket'],
            reconnectionAttempts: 5,
            timeout: 10000
        });
        // A reconnect is a new socket, which the relay has not seen join the session.
        this.socket.on('connect', () => {
            this.socket?.emit('bridge_join', { sessionId: this.sessionId, publicKey: this.publicKeyB64 });
        });
    }

    protected async send(event: string, message: PairMessage) {
        if (!this.socket || !this.sharedKey) throw new Error('Pairing is not connected');
        const encrypted = await encryptMessage(JSON.stringify(message), this.sharedKey);
        this.socket.emit(event, { sessionId: this.sessionId, encrypted });
    }

    protected async open(encrypted: string, key: CryptoKey): Promise<PairMessage> {
        return JSON.parse(await decryptMessage(encrypted, key)) as PairMessage;
    }

    public close() {
        this.socket?.disconnect();
        this.socket = null;
        this.sharedKey = null;
        this.keyPair = null;
    }
}

// ExtensionPairing runs in the extension: it shows the QR code and answers the phone.
export class ExtensionPairing extends PairingSession {
    private phoneKeys: CryptoKey[] = [];
    private attempts = 0;
    private queue: Promise<void> = Promise.resolve();

    constructor(
        // Returns the accounts if the password unlocks this extension, or null.
        private checkPassword: (password: string) => Promise<Account[] | null>,
        // Saves the phone's changes to this extension's accounts.
        private applyChanges: (upsert: Account[], remove: AccountRef[]) => Promise<void>,
        private onStatus: (status: ExtensionPairingStatus) => void
    ) {
        super();
    }

    // start opens a session and returns the text to show as a QR code.
    public async start(): Promise<string> {
        this.sessionId = randomSessionId();
        this.keyPair = await generateEncryptionKeys();
        this.publicKeyB64 = await exportKeyToBase64(this.keyPair.publicKey);
        this.connect();
        const socket = this.socket!;

        // Brief drops are retried; only report the server once every retry has failed.
        socket.io.on('reconnect_failed', () => this.onStatus({ state: 'error', message: 'server' }));
        socket.on('bridge_signer_ready', (data: { publicKey?: string }) => {
            this.queue = this.queue.then(() => this.addPhoneKey(data?.publicKey));
        });
        socket.on('bridge_validate_pin', (data: { encrypted?: string }) => {
            this.queue = this.queue.then(() => this.handlePassword(data?.encrypted));
        });
        socket.on('bridge_request', (data: { encrypted?: string }) => {
            this.queue = this.queue.then(() => this.handleChanges(data?.encrypted));
        });

        this.onStatus({ state: 'waiting' });
        return `${QR_PREFIX}${this.sessionId}:${this.publicKeyB64}`;
    }

    private async addPhoneKey(publicKeyB64?: string) {
        if (!this.keyPair || !publicKeyB64 || this.sharedKey || this.phoneKeys.length >= MAX_PHONE_KEYS) return;
        try {
            const key = await importKeyFromBase64(publicKeyB64, 'public');
            this.phoneKeys.push(await deriveSharedSecret(this.keyPair.privateKey, key));
        } catch {
            // Not a usable key; ignore it.
        }
    }

    private async handlePassword(encrypted?: string) {
        if (!encrypted || this.sharedKey || this.attempts >= MAX_PASSWORD_ATTEMPTS) return;
        let password: string | null = null;
        let senderKey: CryptoKey | null = null;
        for (const key of this.phoneKeys) {
            try {
                const message = await this.open(encrypted, key);
                if (message.type === 'password') {
                    password = message.password;
                    senderKey = key;
                    break;
                }
            } catch {
                // Encrypted for another key; try the next one.
            }
        }
        if (password === null || !senderKey) return;

        this.attempts += 1;
        const accounts = await this.checkPassword(password);
        if (!accounts) {
            const attemptsLeft = MAX_PASSWORD_ATTEMPTS - this.attempts;
            this.sharedKey = senderKey;
            await this.send('bridge_response', { type: 'password_rejected', attemptsLeft });
            this.sharedKey = null;
            if (attemptsLeft <= 0) {
                this.onStatus({ state: 'locked_out' });
                this.close();
            } else {
                this.onStatus({ state: 'wrong_password', attemptsLeft });
            }
            return;
        }

        // From here on only this phone is trusted.
        this.sharedKey = senderKey;
        this.phoneKeys = [];
        await this.send('bridge_sync_accounts', { type: 'accounts', accounts });
        this.onStatus({ state: 'reviewing' });
    }

    private async handleChanges(encrypted?: string) {
        if (!encrypted || !this.sharedKey) return;
        let message: PairMessage;
        try {
            message = await this.open(encrypted, this.sharedKey);
        } catch {
            return;
        }
        if (message.type !== 'changes') return;
        try {
            await this.applyChanges(message.upsert, message.remove);
            await this.send('bridge_response', { type: 'applied' });
            this.onStatus({ state: 'done', summary: message.summary });
        } catch (error: any) {
            await this.send('bridge_response', { type: 'apply_failed', error: error?.message || 'save failed' });
            this.onStatus({ state: 'error', message: error?.message || 'save failed' });
        }
    }
}

// PhonePairing runs on the phone: it scans the code, sends the password and the changes.
export class PhonePairing extends PairingSession {
    private replyWaiter: ((message: PairMessage) => void) | null = null;

    public static isPairingCode(text: string) {
        return text.startsWith(QR_PREFIX);
    }

    public async connectTo(qrText: string) {
        const [sessionId, extensionKeyB64] = qrText.slice(QR_PREFIX.length).split(':');
        if (!sessionId || !extensionKeyB64) throw new Error('Invalid pairing code');
        this.sessionId = sessionId;
        this.keyPair = await generateEncryptionKeys();
        this.publicKeyB64 = await exportKeyToBase64(this.keyPair.publicKey);
        const extensionKey = await importKeyFromBase64(extensionKeyB64, 'public');
        this.sharedKey = await deriveSharedSecret(this.keyPair.privateKey, extensionKey);
        this.connect();

        const deliver = async (encrypted?: string) => {
            if (!encrypted || !this.sharedKey || !this.replyWaiter) return;
            try {
                const message = await this.open(encrypted, this.sharedKey);
                const waiter = this.replyWaiter;
                this.replyWaiter = null;
                waiter(message);
            } catch {
                // Not from the extension; ignore it.
            }
        };
        this.socket!.on('bridge_sync_accounts', (data: { encrypted?: string }) => deliver(data?.encrypted));
        this.socket!.on('bridge_response', (data: { encrypted?: string }) => deliver(data?.encrypted));
    }

    private waitForReply(): Promise<PairMessage> {
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                this.replyWaiter = null;
                reject(new Error('timeout'));
            }, REPLY_TIMEOUT_MS);
            this.replyWaiter = (message) => {
                window.clearTimeout(timer);
                resolve(message);
            };
        });
    }

    // sendPassword returns the extension's accounts, or throws PasswordRejectedError.
    public async sendPassword(password: string): Promise<Account[]> {
        const reply = this.waitForReply();
        await this.send('bridge_validate_pin', { type: 'password', password });
        const message = await reply;
        if (message.type === 'accounts') return message.accounts;
        if (message.type === 'password_rejected') throw new PasswordRejectedError(message.attemptsLeft);
        throw new Error('Unexpected reply');
    }

    public async sendChanges(upsert: Account[], remove: AccountRef[], summary: SyncSummary): Promise<void> {
        const reply = this.waitForReply();
        await this.send('bridge_request', { type: 'changes', upsert, remove, summary });
        const message = await reply;
        if (message.type === 'applied') return;
        if (message.type === 'apply_failed') throw new Error(message.error);
        throw new Error('Unexpected reply');
    }
}
