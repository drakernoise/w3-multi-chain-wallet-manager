import { App, URLOpenListenerEvent } from '@capacitor/app';

export interface SignRequest {
    id: string;
    domain: string;
    operation: string;
    params: any;
    timestamp: number;
    callbackUrl?: string;
}

class MobileProviderService {
    private pendingRequests: Map<string, SignRequest> = new Map();
    private listeners: ((request: SignRequest) => void)[] = [];

    constructor() {
        this.clearLegacyPermissions();
        this.setupDeepLinkListener();
    }

    // Earlier versions let a site be remembered so its requests were signed without asking.
    // A link cannot prove which site sent it, so any stored grant is discarded.
    private clearLegacyPermissions() {
        try {
            localStorage.removeItem('gravity_mobile_permissions');
        } catch (e) {
            console.error('[MobileProvider] Failed to clear old permissions:', e);
        }
    }

    private setupDeepLinkListener() {
        App.addListener('appUrlOpen', (event: URLOpenListenerEvent) => {
            console.log('[MobileProvider] Deep link received:', event.url);
            this.handleDeepLink(event.url);
        });
    }

    private handleDeepLink(url: string) {
        console.log('[MobileProvider] handleDeepLink called with:', url);
        try {
            const parsedUrl = new URL(url);
            const scheme = parsedUrl.protocol.replace(':', '').toLowerCase();
            const validSchemes = ['gravitywallet', 'whalevault', 'hive', 'steem', 'blurt'];

            if (!validSchemes.includes(scheme)) {
                console.log('[MobileProvider] Unsupported scheme:', scheme);
                return;
            }

            console.log(`[MobileProvider] Handling ${scheme} protocol`);

            const params: any = {};
            // Extract query params
            parsedUrl.searchParams.forEach((value, key) => {
                params[key] = value;
            });

            // Protocol Mapping (Normalization)
            let domain = params.domain || params.app || 'unknown';
            let operation = params.operation || params.op || 'unknown';
            
            // Handle hive://sign/voters/... style path params if needed
            if (!params.operation && parsedUrl.pathname.includes('/sign/')) {
                const parts = parsedUrl.pathname.split('/');
                operation = parts[2]; // hive://sign/transfer -> transfer
            }

            const request: SignRequest = {
                id: params.id || Date.now().toString(),
                domain: domain,
                operation: operation,
                params: params,
                timestamp: Date.now(),
                callbackUrl: params.callback || params.redirect_uri
            };

            console.log('[MobileProvider] Created normalized request:', request.id, 'Op:', request.operation);
            this.pendingRequests.set(request.id, request);
            this.notifyListeners(request);
        } catch (e) {
            console.error('[MobileProvider] Failed to parse deep link:', e);
        }
    }

    public onSignRequest(callback: (request: SignRequest) => void) {
        console.log('[MobileProvider] Registering sign request listener');
        console.log('[MobileProvider] Pending requests count:', this.pendingRequests.size);
        this.listeners.push(callback);
        // Replay pending requests immediately
        this.pendingRequests.forEach(req => {
            console.log('[MobileProvider] Replaying pending request:', req.id);
            callback(req);
        });
    }

    public getPendingRequest(id: string) {
        return this.pendingRequests.get(id);
    }

    public approveRequest(requestId: string, result: any) {
        console.log(`[MobileProvider] approving request: ${requestId}`);
        console.log('[GWDBG][mobile-provider:approve]', JSON.stringify({ requestId, hasResult: !!result, resultType: typeof result }));
        const request = this.pendingRequests.get(requestId);
        if (!request) return;

        this.pendingRequests.delete(requestId);
    }

    public rejectRequest(requestId: string) {
        console.log(`[MobileProvider] rejecting request: ${requestId}`);
        console.log('[GWDBG][mobile-provider:reject]', JSON.stringify({ requestId }));
        const request = this.pendingRequests.get(requestId);
        if (!request) return;

        this.pendingRequests.delete(requestId);
    }

    private notifyListeners(request: SignRequest) {
        this.listeners.forEach(listener => listener(request));
    }
}

export const mobileProvider = new MobileProviderService();
