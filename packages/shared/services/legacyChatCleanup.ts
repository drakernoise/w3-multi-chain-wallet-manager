import { storageService } from './storageService';

const CHAT_PREFIX = 'gravity_chat_';
// Keys the chat wrote through storageService rather than straight to localStorage.
const STORED_CHAT_KEYS = ['gravity_chat_key', 'gravity_chat_pub'];

/**
 * clearLegacyChatData removes what the removed chat feature left on the device,
 * including its private keys. It is safe to run on every start.
 */
export async function clearLegacyChatData(): Promise<void> {
    try {
        const stale: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (key && key.startsWith(CHAT_PREFIX)) stale.push(key);
        }
        stale.forEach((key) => localStorage.removeItem(key));
        await Promise.all(STORED_CHAT_KEYS.map((key) => storageService.removeItem(key)));
    } catch (e) {
        console.warn('Gravity: could not remove the old chat data', e);
    }
}
