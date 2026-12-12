import React, { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Account } from '../types';
import { AccountRef } from '../utils/accountSync';
import { ExtensionPairing, ExtensionPairingStatus } from '../services/pairingService';
import { useTranslation } from '../contexts/LanguageContext';
import { PairSummary } from './PairSummary';

interface PairPhoneModalProps {
    onClose: () => void;
    // Returns this extension's accounts if the password is right, or null.
    checkPassword: (password: string) => Promise<Account[] | null>;
    // Saves the changes the phone decided for this extension.
    applyChanges: (upsert: Account[], remove: AccountRef[]) => Promise<void>;
}

// PairPhoneModal is the extension side of pairing: it shows the QR code and reports progress.
// All decisions are taken on the phone.
export const PairPhoneModal: React.FC<PairPhoneModalProps> = ({ onClose, checkPassword, applyChanges }) => {
    const { t } = useTranslation();
    const [qrText, setQrText] = useState<string | null>(null);
    const [status, setStatus] = useState<ExtensionPairingStatus>({ state: 'waiting' });
    const callbacks = useRef({ checkPassword, applyChanges });
    callbacks.current = { checkPassword, applyChanges };

    useEffect(() => {
        const pairing = new ExtensionPairing(
            (password) => callbacks.current.checkPassword(password),
            (upsert, remove) => callbacks.current.applyChanges(upsert, remove),
            setStatus
        );
        pairing.start().then(setQrText).catch((error) => setStatus({ state: 'error', message: String(error?.message || error) }));
        return () => pairing.close();
    }, []);

    const showQr = status.state === 'waiting' || status.state === 'wrong_password';

    return (
        <div className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto p-3 sm:p-4 bg-dark-900/90 backdrop-blur-md animate-fadeIn">
            <div className="bg-dark-800 border border-dark-600 rounded-[28px] max-w-sm w-full shadow-2xl relative my-auto p-6 flex flex-col gap-5">
                <button onClick={onClose} className="absolute top-4 right-4 text-slate-500 hover:text-white transition-colors" aria-label={t('common.close')}>
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>

                <div className="text-center">
                    <h2 className="text-xl font-black text-white mb-2 tracking-tight">{t('pair.cta_phone')}</h2>
                    <p className="text-xs text-slate-400">{t('pair.ext_subtitle')}</p>
                </div>

                {showQr && (
                    <>
                        <div className="self-center p-4 bg-white rounded-3xl">
                            {qrText ? (
                                <QRCodeSVG value={qrText} size={200} level="M" />
                            ) : (
                                <div style={{ width: 200, height: 200 }} className="flex items-center justify-center">
                                    <div className="w-8 h-8 border-4 border-purple-500 border-t-transparent rounded-full animate-spin" />
                                </div>
                            )}
                        </div>
                        <ol className="space-y-2">
                            {['pair.ext_step1', 'pair.ext_step2', 'pair.ext_step3'].map((key, index) => (
                                <li key={key} className="flex items-center gap-3 bg-dark-900/50 p-3 rounded-2xl border border-dark-700/50">
                                    <span className="w-6 h-6 bg-purple-600 rounded-lg flex items-center justify-center text-[11px] font-black shrink-0">{index + 1}</span>
                                    <span className="text-xs text-slate-300">{t(key)}</span>
                                </li>
                            ))}
                        </ol>
                        {status.state === 'wrong_password' ? (
                            <p className="text-xs text-center text-yellow-400">{t('pair.ext_wrong_password', { count: status.attemptsLeft })}</p>
                        ) : (
                            <p className="text-xs text-center text-slate-500">{t('pair.ext_waiting')}</p>
                        )}
                    </>
                )}

                {status.state === 'reviewing' && (
                    <p className="text-sm text-center text-slate-200 py-6">{t('pair.ext_reviewing')}</p>
                )}

                {status.state === 'done' && (
                    <div className="flex flex-col items-center gap-4">
                        <p className="font-black text-green-400 uppercase tracking-widest text-sm">{t('pair.done_title')}</p>
                        <PairSummary summary={status.summary} />
                        <button onClick={onClose} className="w-full py-3 bg-dark-700 hover:bg-dark-600 rounded-xl text-sm font-bold">{t('pair.done_close')}</button>
                    </div>
                )}

                {status.state === 'locked_out' && (
                    <p className="text-sm text-center text-red-400 py-4">{t('pair.ext_locked_out')}</p>
                )}

                {status.state === 'error' && (
                    <p className="text-sm text-center text-red-400 py-4">
                        {status.message === 'server' ? t('pair.error_server') : t('pair.error_generic', { message: status.message })}
                    </p>
                )}

                <p className="text-[10px] text-center text-slate-500 border-t border-dark-700 pt-4">{t('pair.e2ee')}</p>
            </div>
        </div>
    );
};
