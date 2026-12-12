import './polyfills/chrome'
import { useState, useEffect, useRef } from 'react'
import { Chain, WalletState, Account, Vault } from '@types'
import { LanguageProvider } from '@contexts/LanguageContext'
import { NotificationProvider } from '@contexts/NotificationContext'
import { LockScreen } from '@components/LockScreen'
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
import { storageService } from '@services/storageService'
import { PairWithComputerModal } from './components/PairWithComputerModal'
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
  const [currentView, setCurrentView] = useState<'wallets' | 'multisig' | 'settings'>('wallets')
  const [activeChain, setActiveChain] = useState<Chain>(Chain.BLURT)

  // Bridge State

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
  const [showPairing, setShowPairing] = useState(false)
  const [isRefreshingWallets, setIsRefreshingWallets] = useState(false)
  const historyCacheRef = useRef<HistoryCache>({})
  const historySyncInFlightRef = useRef<Set<string>>(new Set())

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
              setCurrentView(restoredVault.accounts.length > 0 ? 'wallets' : 'settings');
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
          setCurrentView('settings');
        }
      } catch (e) {
        console.error("Failed to load state", e);
        setIsLocked(false);
        setCurrentView('settings');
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
      setCurrentView('settings');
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
  // Saves the phone's accounts after pairing; the extension has already saved its part.
  const handlePairingSaved = async (accounts: Account[]) => {
    setWalletState(prev => ({ ...prev, accounts, encryptedMaster: true }))
    await persistAccountsVault(accounts)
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
            {/* Nav Labels removed from Header for cleaner look as they are in nav bar now */}
          </div>
        </div>
        <div className="w-10 h-10 rounded-2xl bg-dark-800 border border-dark-700 flex items-center justify-center font-bold text-purple-400">
          {walletState.accounts[0]?.name?.substring(0, 1).toUpperCase() || 'G'}
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col min-h-0 overflow-y-auto relative no-scrollbar">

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
              onPair={() => setShowPairing(true)}
              pairTarget="computer"
            />
          </div>
        )}
      </main>

      {/* Navigation Bar */}
      <nav className="shrink-0 grid grid-cols-3 gap-2 border-t border-dark-800 pt-6 mt-4">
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

      {showPairing && (
        <PairWithComputerModal
          accounts={walletState.accounts}
          onSaved={handlePairingSaved}
          onClose={() => setShowPairing(false)}
        />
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
