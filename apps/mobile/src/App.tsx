import './polyfills/chrome'
import { useState, useEffect, useRef } from 'react'
import { Chain, WalletState, Account, Vault, SyncPayload } from '@types'
import { LanguageProvider } from '@contexts/LanguageContext'
import { NotificationProvider } from '@contexts/NotificationContext'
import { LockScreen } from '@components/LockScreen'
import { bridgeService, SignRequest, SignResponse } from '@services/bridgeService'
import { requiresActiveAuthority, selectBroadcastKey } from 'gravity-shared/utils/authority'
import {
  broadcastTransfer,
  broadcastOperations,
  broadcastVote,
  broadcastCustomJson,
  signMessage,
  fetchBalances,
  fetchAccountHistory,
  getHistoryItemKey,
  HistoryItem
} from '@services/chainService'
import { ensureMobileInternalKey, getVault, saveVault, tryRestoreSession, unlockVaultWithCachedSession } from '@services/cryptoService'
import { clearLegacyChatData } from '@services/legacyChatCleanup'
import { storageService } from '@services/storageService'
import { scanGravityQrCode } from './services/gravityQrScanner'
import 'gravity-shared/styles/global.css'
import './App.css'

// Shared Components
import { WalletView } from '@components/WalletView'
import { MultiSig } from '@components/MultiSig'
import { TransferModal } from '@components/TransferModal'
import { ReceiveModal } from '@components/ReceiveModal'
import { HistoryModal } from '@components/HistoryModal'
import { ImportModal } from '@components/ImportModal'
import { ManageAccountModal } from '@components/ManageAccountModal'
import { ManageWallets } from '@components/ManageWallets'

function App() {
  return (
    <LanguageProvider>
      <NotificationProvider>
        <MobileContent />
      </NotificationProvider>
    </LanguageProvider>
  )
}

function MobileContent() {
  const HISTORY_CACHE_STORAGE_KEY = 'gravity_account_history_cache_v1'
  const LAST_WALLET_CHAIN_STORAGE_KEY = 'gravity_last_wallet_chain'
  const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000

  type HistoryCacheEntry = {
    items: HistoryItem[]
    updatedAt: number
    error?: string | null
    partial?: boolean
  }
  type HistoryCache = Record<string, HistoryCacheEntry>

  const [isLocked, setIsLocked] = useState(true)
  const [walletState, setWalletState] = useState<WalletState>({
    accounts: [],
    encryptedMaster: false,
    useGoogleAuth: false,
    useBiometrics: false,
    useDeviceAuth: false
  })
  const [needsSave, setNeedsSave] = useState(false)

  // Navigation & View State
  const [currentView, setCurrentView] = useState<'wallets' | 'multisig' | 'bridge' | 'settings'>('wallets')
  const [activeChain, setActiveChain] = useState<Chain>(Chain.BLURT)

  // Bridge State
  const [activeRequest, setActiveRequest] = useState<SignRequest | null>(null)
  const [bridgeStatus, setBridgeStatus] = useState('disconnected')

  // Mobile Provider State
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const [mobileMultiSigSync, setMobileMultiSigSync] = useState<{ chain: Chain; syncing: boolean }>({
    chain: activeChain,
    syncing: false
  })


  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  }

  const [activeModal, setActiveModal] = useState<'transfer' | 'receive' | 'history' | 'import' | 'manage' | null>(null)
  const [selectedAccount, setSelectedAccount] = useState<Account | null>(null)
  const [historyCache, setHistoryCache] = useState<HistoryCache>({})
  const [historyLoadingKeys, setHistoryLoadingKeys] = useState<Record<string, boolean>>({})
  const [historyCacheLoaded, setHistoryCacheLoaded] = useState(false)
  const [walletChainRestored, setWalletChainRestored] = useState(false)

  // QR & PIN Pairing State
  const [showPinPrompt, setShowPinPrompt] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [pinValue, setPinValue] = useState('')
  const [isRefreshingWallets, setIsRefreshingWallets] = useState(false)
  const historyCacheRef = useRef<HistoryCache>({})
  const historySyncInFlightRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    clearLegacyChatData()
  }, [])

  useEffect(() => {
    storageService.getItem(LAST_WALLET_CHAIN_STORAGE_KEY)
      .then((storedChain) => {
        if (storedChain === Chain.BLURT || storedChain === Chain.HIVE || storedChain === Chain.STEEM) {
          setActiveChain(storedChain)
        }
      })
      .catch((error) => console.warn('[Mobile] Failed to restore last wallet chain:', error))
      .finally(() => setWalletChainRestored(true))
  }, [])

  useEffect(() => {
    if (!walletChainRestored) return
    storageService.setItem(LAST_WALLET_CHAIN_STORAGE_KEY, activeChain)
      .catch((error) => console.warn('[Mobile] Failed to persist wallet chain:', error))
  }, [activeChain, walletChainRestored])

  const getHistoryCacheKey = (account: Pick<Account, 'chain' | 'name'>) =>
    `${account.chain}:${account.name}`.toLowerCase()

  const persistHistoryCache = async (nextCache: HistoryCache) => {
    try {
      await storageService.setItem(HISTORY_CACHE_STORAGE_KEY, JSON.stringify(nextCache))
    } catch (error) {
      console.warn('[Mobile] History cache save failed:', error)
    }
  }

  const updateHistoryCacheEntry = (key: string, entry: HistoryCacheEntry) => {
    setHistoryCache(prev => {
      const next = { ...prev, [key]: entry }
      historyCacheRef.current = next
      persistHistoryCache(next)
      return next
    })
  }

  const mergeHistoryItems = (existing: HistoryItem[], incoming: HistoryItem[]) => {
    const byKey = new Map<string, HistoryItem>()
    ;[...incoming, ...existing].forEach(item => {
      byKey.set(getHistoryItemKey(item), item)
    })

    return Array.from(byKey.values())
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 250)
  }

  const refreshAccountHistory = async (account: Account, force = false, partial = false) => {
    const key = getHistoryCacheKey(account)
    const cached = historyCacheRef.current[key]
    const cachedItems = cached?.items || []
    const isProducerReward = (item: HistoryItem) =>
      item.type === 'producer_reward' || (item.type === 'reward' && item.memo === 'Producer Reward')
    const hasVisibleHistory = cachedItems.some(item => !isProducerReward(item))
    const cacheIsFresh = !!cached &&
      hasVisibleHistory &&
      !cached.partial &&
      Date.now() - cached.updatedAt < HISTORY_CACHE_TTL_MS
    const shouldIncremental = hasVisibleHistory && !cached?.partial && !partial && (force || !cacheIsFresh)

    if (!force && cacheIsFresh) return cachedItems
    if (historySyncInFlightRef.current.has(key)) return cachedItems

    historySyncInFlightRef.current.add(key)
    setHistoryLoadingKeys(prev => ({ ...prev, [key]: true }))

    try {
      const fetchedItems = await fetchAccountHistory(
        account.chain,
        account.name,
        shouldIncremental
          ? { incremental: true, knownItemKeys: cachedItems.map(getHistoryItemKey) }
          : partial
            ? { maxPages: 5 }
            : {}
      )
      const items = shouldIncremental
        ? mergeHistoryItems(cachedItems, fetchedItems)
        : partial && cachedItems.length > 0
          ? mergeHistoryItems(cachedItems, fetchedItems)
          : fetchedItems

      updateHistoryCacheEntry(key, {
        items,
        updatedAt: Date.now(),
        error: null,
        partial
      })
      return items
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      updateHistoryCacheEntry(key, {
        items: cachedItems,
        updatedAt: cached?.updatedAt || Date.now(),
        error: message,
        partial: cached?.partial
      })
      return cachedItems
    } finally {
      historySyncInFlightRef.current.delete(key)
      setHistoryLoadingKeys(prev => {
        const next = { ...prev }
        delete next[key]
        return next
      })
    }
  }

  const preloadHistory = async (accounts: Account[]) => {
    for (const account of accounts) {
      await refreshAccountHistory(account, false, true)
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  }

  const persistAccountsVault = async (accounts: Account[]) => {
    const vault: Vault = { accounts, lastUpdated: Date.now() }
    const hasSession = await tryRestoreSession()

    if (hasSession) {
      await saveVault('cached', vault)
      return
    }

    const internalKey = await ensureMobileInternalKey()
    await saveVault(internalKey, vault)
    await tryRestoreSession()
  }

  useEffect(() => {
    const loadHistoryCache = async () => {
      try {
        const raw = await storageService.getItem(HISTORY_CACHE_STORAGE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object') {
            historyCacheRef.current = parsed
            setHistoryCache(parsed)
          }
        }
      } catch (error) {
        console.warn('[Mobile] History cache load failed:', error)
      } finally {
        setHistoryCacheLoaded(true)
      }
    }

    loadHistoryCache()
  }, [])

  useEffect(() => {
    if (isLocked || !historyCacheLoaded || walletState.accounts.length === 0) return
    preloadHistory(walletState.accounts)
  }, [historyCacheLoaded, isLocked, walletState.accounts])

  useEffect(() => {
    // 1. Initialize Services
    bridgeService.onStatusChange = (status) => setBridgeStatus(status)
    bridgeService.onSignRequest = (req) => {
      setActiveRequest(req)
      setCurrentView('bridge')
    }
    bridgeService.onSyncAccounts = (payload) => {
      console.log('[Mobile] Sync payload received:', payload)
      const accounts = payload.accounts || []
      setWalletState(prev => ({
        ...prev,
        accounts,
        encryptedMaster: true,
        useGoogleAuth: payload.settings?.useGoogleAuth ?? prev.useGoogleAuth,
        useBiometrics: payload.settings?.useBiometrics ?? prev.useBiometrics,
        useDeviceAuth: payload.settings?.useDeviceAuth ?? prev.useDeviceAuth,
        useTOTP: payload.settings?.useTOTP ?? prev.useTOTP
      }))
      persistAccountsVault(accounts).catch(err =>
        console.error('[Mobile] Immediate vault save after sync failed', err)
      )
      setNeedsSave(true)
      setIsVerifying(false)
      setShowPinPrompt(false)
      showToast("Accounts imported from extension successfully!")
    }
    bridgeService.init()

    // 2. Load Persisted State
    const loadState = async () => {
      try {
        console.log('[Mobile] Checking for existing vault...');
        const vaultData = await getVault();
        if (vaultData) {
          const restoredSession = await tryRestoreSession()
          if (restoredSession) {
            const restoredVault = await unlockVaultWithCachedSession()
            if (restoredVault) {
              console.log('[GWDBG][mobile:vault-auto-restored]', JSON.stringify({ accountCount: restoredVault.accounts.length }))
              setWalletState(prev => ({
                ...prev,
                accounts: restoredVault.accounts,
                encryptedMaster: true,
              }));
              setIsLocked(false);
              setCurrentView(restoredVault.accounts.length > 0 ? 'wallets' : 'bridge');
              return;
            }
          }
          console.log('[Mobile] Vault found, showing lock screen');
          setWalletState(prev => ({
            ...prev,
            accounts: [],
            encryptedMaster: true,
          }));
          setIsLocked(true);
        } else {
          console.log('[Mobile] No vault found, showing onboarding');
          setIsLocked(false);
          setCurrentView('bridge');
        }
      } catch (e) {
        console.error("Failed to load state", e);
        setIsLocked(false);
        setCurrentView('bridge');
      }
    };
    loadState();

  }, [])

  // 3. Auto-Save Logic
  useEffect(() => {
    if (!isLocked && needsSave && walletState.encryptedMaster) {
      const vault: Vault = { accounts: walletState.accounts, lastUpdated: Date.now() };
      persistAccountsVault(walletState.accounts)
        .then(() => setNeedsSave(false))
        .catch(err => console.error("Auto-save failed", err));
    }
  }, [walletState.accounts, isLocked, needsSave, walletState.encryptedMaster])


  const handleUnlock = (accounts: any[]) => {
    setWalletState(prev => ({ ...prev, accounts, encryptedMaster: true }))
    setIsLocked(false)
    if (accounts.length > 0) {
      setCurrentView('wallets');
    } else {
      setCurrentView('bridge');
    }
  }

  const refreshWalletBalances = async () => {
    if (isRefreshingWallets || walletState.accounts.length === 0) return

    setIsRefreshingWallets(true)
    showToast(`Refreshing ${walletState.accounts.length} wallet${walletState.accounts.length === 1 ? '' : 's'}...`)
    console.log('[GWDBG][wallets:refresh:start]', JSON.stringify({
      accountCount: walletState.accounts.length,
      chains: [...new Set(walletState.accounts.map((account) => account.chain))]
    }))
    try {
      const refreshedAccounts = await Promise.all(
        walletState.accounts.map(async (account) => {
          try {
            const balances = await fetchBalances(account.chain, account.name)
            console.log('[GWDBG][wallets:refresh:account]', JSON.stringify({
              account: account.name,
              chain: account.chain,
              primary: balances.primary,
              secondary: balances.secondary,
              staked: balances.staked
            }))
            return {
              ...account,
              balance: balances.primary,
              secondaryBalance: balances.secondary,
              stakedBalance: balances.staked,
              powerDownActive: balances.powerDownActive,
              nextPowerDown: balances.nextPowerDown,
              powerDownAmount: balances.powerDownAmount
            }
          } catch (error) {
            console.error('[Mobile] Failed to refresh balances for account', account.name, account.chain, error)
            return account
          }
        })
      )

      setWalletState((prev) => ({ ...prev, accounts: refreshedAccounts }))
      setNeedsSave(true)
      showToast(`Wallet refresh complete (${refreshedAccounts.length})`)
      console.log('[GWDBG][wallets:refresh:done]', JSON.stringify({
        refreshedCount: refreshedAccounts.length
      }))
    } catch (error) {
      console.error('[Mobile] Wallet refresh failed', error)
      showToast('Wallet refresh failed')
    } finally {
      setIsRefreshingWallets(false)
    }
  }

  const handleRefresh = async () => {
    console.log("Refreshing balances...")
    await refreshWalletBalances()
  }

  useEffect(() => {
    if (!isLocked && currentView === 'wallets' && walletState.accounts.length > 0) {
      refreshWalletBalances().catch((error) => {
        console.error('[Mobile] Auto refresh balances failed', error)
      })
    }
  }, [currentView, walletState.accounts.length, isLocked])

  // --- Bridge Handlers ---
  const handleApprove = async () => {
    if (!activeRequest) return
    const account = walletState.accounts.find(a => a.chain === activeRequest.chain && a.name === activeRequest.payload.username)

    if (!account || !account.activeKey) {
      showToast("Account not found or missing active key")
      return
    }

    try {
      const result = await broadcastTransfer(
        activeRequest.chain as Chain,
        account.name,
        account.activeKey,
        activeRequest.payload.to,
        activeRequest.payload.amount,
        activeRequest.payload.memo,
        activeRequest.payload.symbol
      )

      const response: SignResponse = {
        id: activeRequest.id,
        success: result.success,
        result: result.success ? { txId: result.txId } : undefined,
        error: result.success ? undefined : result.error
      }

      await bridgeService.sendResponse(response)
      setActiveRequest(null)
    } catch (e) {
      console.error("Signing failed", e)
      showToast("Signing failed: " + e)
    }
  }

  const handleReject = async () => {
    if (!activeRequest) return
    const response: SignResponse = {
      id: activeRequest.id,
      success: false,
      error: "User rejected request"
    }
    await bridgeService.sendResponse(response)
    setActiveRequest(null)
  }

  // --- Mobile Provider Handlers ---
  const handleDeviceSyncImport = async (payload: SyncPayload) => {
    const mergedAccounts = [...walletState.accounts]
    payload.accounts.forEach((account) => {
      if (!mergedAccounts.find((candidate) => candidate.name === account.name && candidate.chain === account.chain)) {
        mergedAccounts.push(account)
      }
    })

    setWalletState(prev => ({
      ...prev,
      accounts: mergedAccounts,
      useGoogleAuth: payload.settings?.useGoogleAuth ?? prev.useGoogleAuth,
      useBiometrics: payload.settings?.useBiometrics ?? prev.useBiometrics,
      useDeviceAuth: payload.settings?.useDeviceAuth ?? prev.useDeviceAuth,
      useTOTP: payload.settings?.useTOTP ?? prev.useTOTP
    }))
    await persistAccountsVault(mergedAccounts)
    showToast('Wallet imported from another device')
  }

  const startScan = async () => {
    try {
      console.log('[Scanner] Opening Gravity QR scanner...');
      const qrData = await scanGravityQrCode();
      if (!qrData.startsWith('gravity:bridge:')) {
        showToast("Invalid QR Code: Not a Gravity Bridge session");
        return;
      }

      console.log('[Scanner] Valid Gravity Bridge QR found');
      try {
        await bridgeService.connectToExtension(qrData);
        setShowPinPrompt(true);
      } catch (err) {
        console.error('[Scanner] Bridge connection failed', err);
        showToast("Connection failed: " + err);
      }
    } catch (e: any) {
      const message = String(e?.message || e || '');
      if (message.toLowerCase().includes('scan canceled')) {
        console.log('[Scanner] Scan cancelled by user');
        return;
      }
      console.error("[Scanner] Native scan failed", e);
      showToast("Error opening scanner: " + message);
    }
  }

  const handleValidatePin = async () => {
    if (!pinValue) return;
    setIsVerifying(true);
    try {
      await bridgeService.validatePairing(pinValue.trim());
      // We don't close showPinPrompt here, we wait for onSyncAccounts or an error timeout
      setTimeout(() => {
        setIsVerifying((prev) => {
          if (prev) {
            showToast("Pairing timeout: Please check if the extension is open and the PIN is correct.");
            return false;
          }
          return prev;
        });
      }, 10000);
    } catch (e) {
      setIsVerifying(false);
      showToast("Error sending validation: " + e);
    }
  }

  if (isLocked) {
    return (
      <div className="h-screen w-screen overflow-hidden">
        <LockScreen
          onUnlock={handleUnlock}
          walletState={walletState}
          setWalletState={setWalletState}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col h-screen w-screen text-white relative overflow-hidden transition-colors bg-dark-900 p-6">
      {/* Header */}
      <header className="flex justify-between items-center mb-4 shrink-0 transition-opacity">
        <div>
          <h1 className="text-2xl font-black tracking-tighter">GRAVITY</h1>
          <div className="flex items-center gap-1.5 mt-1">
            {currentView === 'bridge' && (
              <>
                <div className={`w-1.5 h-1.5 rounded-full ${bridgeStatus === 'connected' ? 'bg-green-500' : 'bg-red-500'}`}></div>
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">{bridgeStatus}</span>
              </>
            )}
            {/* Nav Labels removed from Header for cleaner look as they are in nav bar now */}
          </div>
        </div>
        <div className="w-10 h-10 rounded-2xl bg-dark-800 border border-dark-700 flex items-center justify-center font-bold text-purple-400">
          {walletState.accounts[0]?.name?.substring(0, 1).toUpperCase() || 'G'}
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col min-h-0 overflow-y-auto relative no-scrollbar">

        {/* BRIDGE VIEW */}
        {currentView === 'bridge' && (
          !activeRequest ? (
            <div className="flex flex-col items-center space-y-8 animate-fadeIn mt-10">
              <div className="w-64 h-64 bg-dark-800/50 border-2 border-dashed border-purple-500/20 rounded-[40px] flex flex-col items-center justify-center p-8 text-center">
                <div className="w-20 h-20 bg-purple-600/10 rounded-full flex items-center justify-center mb-6 text-purple-400">
                  <svg className="w-10 h-10" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 4v1m-3 3l3 3m6-3l3 3M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                </div>
                <p className="text-lg font-bold text-white mb-2">Remote Signer</p>
                <p className="text-xs text-slate-500 leading-relaxed">Connect to your browser extension to sign transactions from your phone.</p>
              </div>

              <button
                onClick={startScan}
                className="w-full max-w-[280px] bg-white text-black py-4 rounded-2xl font-black text-sm uppercase tracking-widest shadow-xl active:scale-95 transition-all"
              >
                Pair Device
              </button>
            </div>
          ) : (
            <div className="w-full bg-dark-800 border border-dark-700 rounded-3xl p-6 shadow-2xl animate-slideUp">
              {/* Sign Request UI */}
              <div className="flex items-center gap-3 mb-6">
                <div className="w-12 h-12 bg-purple-600 rounded-2xl flex items-center justify-center text-white">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
                </div>
                <div>
                  <h2 className="font-black text-lg">Sign Request</h2>
                  <p className="text-[10px] text-slate-500 uppercase font-bold tracking-widest">{activeRequest.origin}</p>
                </div>
              </div>

              <div className="space-y-4 mb-8">
                <div className="bg-dark-900/50 rounded-2xl p-4 border border-dark-700">
                  <span className="text-[10px] text-slate-500 uppercase font-black block mb-1">{(activeRequest as any).operation || 'Transfer'}</span>
                  <div className="flex justify-between items-end">
                    <span className="text-2xl font-black text-white">{activeRequest.payload.amount}</span>
                    <span className="text-sm font-bold text-purple-400 mb-1">{activeRequest.payload.symbol || activeRequest.chain}</span>
                  </div>
                </div>

                <div className="flex flex-col gap-1 px-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-500">To:</span>
                    <span className="font-bold">@{activeRequest.payload.to}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-500">From:</span>
                    <span className="font-bold">@{activeRequest.payload.username}</span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button onClick={handleReject} className="py-4 rounded-2xl bg-dark-700 text-slate-300 font-bold text-sm">Reject</button>
                <button onClick={handleApprove} className="py-4 rounded-2xl bg-purple-600 text-white font-black text-sm">Approve</button>
              </div>
            </div>
          )
        )}

        {/* WALLETS VIEW */}
        {currentView === 'wallets' && (
          <WalletView
            chain={activeChain}
            accounts={walletState.accounts.filter(a => a.chain === activeChain)}
            isRefreshing={isRefreshingWallets}
            onChainChange={setActiveChain}
            onManage={(acc) => { setSelectedAccount(acc); setActiveModal('manage'); }}
            onSend={(acc) => { setSelectedAccount(acc); setActiveModal('transfer'); }}
            onReceive={(acc) => { setSelectedAccount(acc); setActiveModal('receive'); }}
            onHistory={(acc) => {
              setSelectedAccount(acc)
              setActiveModal('history')
              refreshAccountHistory(acc, false, false)
            }}
            onRefresh={handleRefresh}
            onAddAccount={() => setActiveModal('import')}
          />
        )}

        {currentView === 'multisig' && (
          <div className="h-full w-full space-y-4">
            <div className="bg-dark-800 border border-dark-700 rounded-2xl p-4 shadow-xl">
              <div className="flex items-center gap-3">
                <div className={`w-11 h-11 rounded-2xl bg-dark-900 border border-dark-700 flex items-center justify-center ${mobileMultiSigSync.syncing ? 'animate-spin' : ''}`}>
                  <img
                    src={activeChain === Chain.HIVE ? '/Logo_hive.png' : activeChain === Chain.STEEM ? '/logosteem.png' : '/logoblurt.png'}
                    alt={activeChain}
                    className="w-6 h-6 object-contain"
                  />
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-[0.18em] font-black text-slate-500">{activeChain} Network</div>
                  <div className="text-lg font-black text-white leading-tight">MultiSig</div>
                  <div className="text-[11px] text-slate-400 mt-1">
                    {mobileMultiSigSync.syncing ? 'Syncing on-chain proposals...' : 'Review and coordinate multisig proposals on this chain.'}
                  </div>
                </div>
              </div>
            </div>
            <MultiSig
              chain={activeChain}
              accounts={walletState.accounts}
              onChainChange={setActiveChain}
              onSyncStateChange={setMobileMultiSigSync}
            />
          </div>
        )}

        {/* SETTINGS VIEW */}
        {currentView === 'settings' && (
          <div className="h-full w-full p-4 overflow-y-auto">
            <ManageWallets
              accounts={walletState.accounts}
              walletState={walletState}
              setWalletState={setWalletState}
              onEdit={(acc) => { setSelectedAccount(acc); setActiveModal('manage'); }}
              onImport={() => setActiveModal('import')}
              onSyncImport={handleDeviceSyncImport}
            />
          </div>
        )}
      </main>

      {/* Navigation Bar */}
      <nav className="shrink-0 grid grid-cols-4 gap-2 border-t border-dark-800 pt-6 mt-4">
        <button
          onClick={() => setCurrentView('wallets')}
          className={`flex flex-col items-center gap-1.5 transition-all outline-none bg-transparent border-none p-0 ${currentView === 'wallets' ? 'text-purple-400 opacity-100' : 'opacity-30'}`}
          style={{ backgroundColor: 'transparent' }}
        >
          <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" /></svg>
          <span className={`text-[8px] font-black uppercase tracking-widest ${currentView === 'wallets' ? 'border-b border-purple-400' : ''}`}>Wallets</span>
        </button>

        <button
          onClick={() => setCurrentView('multisig')}
          className={`flex flex-col items-center gap-1.5 transition-all outline-none bg-transparent border-none p-0 ${currentView === 'multisig' ? 'text-purple-400 opacity-100' : 'opacity-30'}`}
          style={{ backgroundColor: 'transparent' }}
        >
          <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" /></svg>
          <span className={`text-[8px] font-black uppercase tracking-widest ${currentView === 'multisig' ? 'border-b border-purple-400' : ''}`}>MultiSig</span>
        </button>

        <button
          onClick={() => setCurrentView('bridge')}
          className={`flex flex-col items-center gap-1.5 transition-all outline-none bg-transparent border-none p-0 ${currentView === 'bridge' ? 'text-purple-400 opacity-100' : 'opacity-30'}`}
          style={{ backgroundColor: 'transparent' }}
        >
          <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
          <span className={`text-[8px] font-black uppercase tracking-widest ${currentView === 'bridge' ? 'border-b border-purple-400' : ''}`}>Bridge</span>
        </button>


        <button
          onClick={() => setCurrentView('settings')}
          className={`flex flex-col items-center gap-1.5 transition-all outline-none bg-transparent border-none p-0 ${currentView === 'settings' ? 'text-purple-400 opacity-100' : 'opacity-30'}`}
          style={{ backgroundColor: 'transparent' }}
        >
          <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
          <span className={`text-[8px] font-black uppercase tracking-widest ${currentView === 'settings' ? 'border-b border-purple-400' : ''}`}>Settings</span>
        </button>
      </nav>

      {/* MODALS */}


      {/* 3. Wallet Action Modals */}
      {activeModal === 'import' && (
        <ImportModal
          onClose={() => setActiveModal(null)}
          onImport={(newAccounts) => {
            const updatedAccounts = [...walletState.accounts, ...newAccounts];
            setWalletState(prev => ({ ...prev, accounts: updatedAccounts }));
            setNeedsSave(true);
            setActiveModal(null);
          }}
          initialChain={activeChain}
        />
      )}

      {activeModal === 'transfer' && selectedAccount && (
        <TransferModal
          account={selectedAccount}
          onClose={() => setActiveModal(null)}
          accounts={walletState.accounts}
          disableAccountSelection={true}
          onTransfer={async (fromAcc, to, amount, memo, symbol) => {
            try {
              const result = await broadcastTransfer(
                fromAcc.chain,
                fromAcc.name,
                fromAcc.activeKey!,
                to,
                amount,
                memo,
                symbol
              );
              if (result.success) {
                showToast("Transfer Sent! TX: " + result.txId?.substring(0, 8));
              } else {
                showToast("Failed: " + result.error);
              }
            } catch (e) {
              showToast("Error: " + e);
            }
            setActiveModal(null);
          }}
        />
      )}

      {activeModal === 'receive' && selectedAccount && (
        <ReceiveModal
          account={selectedAccount}
          accounts={walletState.accounts}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'history' && selectedAccount && (
        <HistoryModal
          account={selectedAccount}
          history={historyCache[getHistoryCacheKey(selectedAccount)]?.items || []}
          loading={!!historyLoadingKeys[getHistoryCacheKey(selectedAccount)]}
          loadError={historyCache[getHistoryCacheKey(selectedAccount)]?.error}
          lastUpdated={historyCache[getHistoryCacheKey(selectedAccount)]?.updatedAt}
          onRefresh={() => refreshAccountHistory(selectedAccount, true, false)}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'manage' && selectedAccount && (
        <ManageAccountModal
          account={selectedAccount}
          onClose={() => setActiveModal(null)}
          onDelete={() => {
            const updated = walletState.accounts.filter(a => a.name !== selectedAccount.name || a.chain !== activeChain);
            setWalletState(prev => ({ ...prev, accounts: updated }));
            setNeedsSave(true);
            setActiveModal(null);
          }}
          onSave={(updatedAccount: Account) => {
            const updated = walletState.accounts.map(a => (a.name === updatedAccount.name && a.chain === activeChain) ? updatedAccount : a);
            setWalletState(prev => ({ ...prev, accounts: updated }));
            setNeedsSave(true);
            setActiveModal(null);
          }}
        />
      )}

      {/* 4. Pairing PIN Prompt */}
      {showPinPrompt && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-dark-900/95 backdrop-blur-md animate-fadeIn">
          <div className="bg-dark-800 border border-dark-600 rounded-[32px] p-8 max-w-sm w-full shadow-2xl">
            <div className="text-center mb-6">
              <div className="w-16 h-16 bg-purple-600/20 rounded-full flex items-center justify-center text-purple-400 mx-auto mb-4">
                <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></svg>
              </div>
              <h2 className="text-xl font-black text-white mb-2">Authorize Sync</h2>
              <p className="text-xs text-slate-500 font-medium">Enter your extension PIN to import accounts.</p>
            </div>

            <div className="space-y-6">
              <input
                type="password"
                value={pinValue}
                onChange={(e) => setPinValue(e.target.value)}
                placeholder="Enter PIN"
                className="w-full bg-dark-900 border border-dark-600 rounded-2xl py-4 px-4 text-center text-xl font-bold tracking-[0.5em] focus:outline-none focus:border-purple-500 transition-colors"
                autoFocus
              />
              <div className="flex gap-3">
                <button
                  onClick={() => { setShowPinPrompt(false); setPinValue(''); setIsVerifying(false); }}
                  disabled={isVerifying}
                  className="flex-1 py-4 bg-dark-700 hover:bg-dark-600 disabled:opacity-30 rounded-2xl text-xs font-bold transition-all"
                >
                  Cancel
                </button>
                <button
                  onClick={handleValidatePin}
                  disabled={!pinValue || isVerifying}
                  className="flex-1 py-4 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-2xl text-xs font-black uppercase tracking-widest transition-all shadow-lg active:scale-95 flex items-center justify-center gap-2"
                >
                  {isVerifying ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                      <span>Verifying</span>
                    </>
                  ) : (
                    "Verify"
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 6. In-App Toast Notification */}
      {toastMessage && (
        <div className="fixed top-12 left-0 right-0 z-[200] flex justify-center px-4 animate-slideDown pointer-events-none">
          <div className="bg-purple-900/95 border border-purple-500/50 backdrop-blur-md text-white px-6 py-4 rounded-3xl shadow-2xl flex items-center gap-3">
            <svg className="w-5 h-5 shrink-0 text-purple-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
            <span className="text-xs font-black tracking-wide uppercase">{toastMessage}</span>
          </div>
        </div>
      )}

    </div>
  )
}

export default App
