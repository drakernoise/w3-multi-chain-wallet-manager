import React, { useEffect, useRef, useState } from 'react';
import type { Account } from '@types';
import { useTranslation } from 'gravity-shared/contexts/LanguageContext';
import { PhonePairing, PasswordRejectedError } from 'gravity-shared/services/pairingService';
import {
    accountId,
    buildSyncPlan,
    defaultDecisions,
    diffAccounts,
    SyncDecisions,
    SyncDiff,
    SyncSummary
} from 'gravity-shared/utils/accountSync';
import { PairSummary } from 'gravity-shared/components/PairSummary';
import { scanGravityQrCode } from '../services/gravityQrScanner';

interface PairWithComputerModalProps {
    accounts: Account[];
    // Saves the phone's account list after the extension has applied its part.
    onSaved: (accounts: Account[]) => Promise<void>;
    onClose: () => void;
}

type Step =
    | { name: 'intro'; notice?: string }
    | { name: 'password'; notice?: string }
    | { name: 'checking' }
    | { name: 'review'; there: Account[]; diff: SyncDiff }
    | { name: 'applying' }
    | { name: 'done'; summary: SyncSummary; inSync: boolean }
    | { name: 'failed'; message: string };

const hasChoices = (diff: SyncDiff) => diff.onlyHere.length + diff.onlyThere.length + diff.conflicts.length > 0;

// PairWithComputerModal is the phone side of pairing. It scans the extension's code, sends
// the extension's password, shows every difference with a choice, and applies the result
// on both devices.
export const PairWithComputerModal: React.FC<PairWithComputerModalProps> = ({ accounts, onSaved, onClose }) => {
    const { t } = useTranslation();
    const [step, setStep] = useState<Step>({ name: 'intro' });
    const [password, setPassword] = useState('');
    const [decisions, setDecisions] = useState<SyncDecisions>({ onlyHere: {}, onlyThere: {}, conflicts: {} });
    const pairing = useRef<PhonePairing | null>(null);

    useEffect(() => () => pairing.current?.close(), []);

    const scan = async () => {
        let text = '';
        try {
            text = await scanGravityQrCode();
        } catch (error: any) {
            if (String(error?.message || error).toLowerCase().includes('cancel')) return;
            setStep({ name: 'intro', notice: String(error?.message || error) });
            return;
        }
        if (!PhonePairing.isPairingCode(text)) {
            setStep({ name: 'intro', notice: t('pair.phone_bad_qr') });
            return;
        }
        try {
            pairing.current?.close();
            pairing.current = new PhonePairing();
            await pairing.current.connectTo(text);
            setStep({ name: 'password' });
        } catch {
            setStep({ name: 'intro', notice: t('pair.phone_bad_qr') });
        }
    };

    const apply = async (there: Account[], chosen: SyncDecisions) => {
        setStep({ name: 'applying' });
        const plan = buildSyncPlan(accounts, there, chosen);
        try {
            // The extension saves first; the phone only changes once the extension has confirmed.
            await pairing.current!.sendChanges(plan.thereUpsert, plan.thereRemove, plan.summary);
            await onSaved(plan.here);
            const summary = plan.summary;
            const nothing = Object.values(summary).every((value) => value === 0);
            setStep({ name: 'done', summary, inSync: nothing });
        } catch (error: any) {
            setStep({ name: 'failed', message: error?.message === 'timeout' ? t('pair.phone_timeout') : t('pair.error_generic', { message: error?.message || '' }) });
        } finally {
            pairing.current?.close();
        }
    };

    const submitPassword = async () => {
        if (!password || !pairing.current) return;
        setStep({ name: 'checking' });
        try {
            const there = await pairing.current.sendPassword(password);
            setPassword('');
            const diff = diffAccounts(accounts, there);
            const initial = defaultDecisions(diff);
            setDecisions(initial);
            if (hasChoices(diff)) {
                setStep({ name: 'review', there, diff });
            } else {
                await apply(there, initial);
            }
        } catch (error) {
            setPassword('');
            if (error instanceof PasswordRejectedError) {
                if (error.attemptsLeft <= 0) {
                    pairing.current?.close();
                    setStep({ name: 'failed', message: t('pair.phone_locked_out') });
                } else {
                    setStep({ name: 'password', notice: t('pair.phone_wrong_password', { count: error.attemptsLeft }) });
                }
            } else {
                setStep({ name: 'failed', message: t('pair.phone_timeout') });
            }
        }
    };

    const choose = (group: keyof SyncDecisions, id: string, value: string) =>
        setDecisions((current) => ({ ...current, [group]: { ...current[group], [id]: value } }));

    const option = (selected: boolean, label: string, onClick: () => void) => (
        <button
            onClick={onClick}
            className={`flex-1 py-2 px-2 rounded-lg text-[11px] font-bold transition-colors ${selected ? 'bg-purple-600 text-white' : 'bg-dark-700 text-slate-300'}`}
        >
            {label}
        </button>
    );

    const keyName = (field: string) => t(`pair.key_${field.replace('Key', '')}`);
    const removing = Object.values(decisions.onlyHere).includes('remove') || Object.values(decisions.onlyThere).includes('remove');

    return (
        <div className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto p-4 bg-dark-900/95 backdrop-blur-md animate-fadeIn">
            <div className="bg-dark-800 border border-dark-600 rounded-[28px] w-full max-w-sm shadow-2xl my-auto p-6 flex flex-col gap-5">
                <h2 className="text-xl font-black text-white text-center">{t('pair.cta_computer')}</h2>

                {step.name === 'intro' && (
                    <>
                        <p className="text-sm text-slate-300">{t('pair.phone_intro')}</p>
                        {step.notice && <p className="text-xs text-yellow-400">{step.notice}</p>}
                        <button onClick={scan} className="w-full py-4 rounded-2xl bg-purple-600 text-white font-black text-sm">{t('pair.phone_scan')}</button>
                    </>
                )}

                {step.name === 'password' && (
                    <>
                        <label className="text-sm font-bold text-white">{t('pair.phone_password_label')}</label>
                        <p className="text-xs text-slate-400 -mt-3">{t('pair.phone_password_hint')}</p>
                        <input
                            type="password"
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter') submitPassword(); }}
                            autoFocus
                            className="w-full bg-dark-900 border border-dark-600 rounded-2xl py-4 px-4 text-center text-lg font-bold focus:outline-none focus:border-purple-500"
                        />
                        {step.notice && <p className="text-xs text-yellow-400">{step.notice}</p>}
                        <button onClick={submitPassword} disabled={!password} className="w-full py-4 rounded-2xl bg-purple-600 disabled:opacity-40 text-white font-black text-sm">{t('pair.phone_continue')}</button>
                    </>
                )}

                {(step.name === 'checking' || step.name === 'applying') && (
                    <div className="flex flex-col items-center gap-3 py-6">
                        <div className="w-8 h-8 border-4 border-purple-500 border-t-transparent rounded-full animate-spin" />
                        <p className="text-sm text-slate-300">{t(step.name === 'checking' ? 'pair.phone_checking' : 'pair.applying')}</p>
                    </div>
                )}

                {step.name === 'review' && (
                    <>
                        <div>
                            <p className="text-sm font-bold text-white">{t('pair.review_title')}</p>
                            <p className="text-xs text-slate-400 mt-1">{t('pair.review_intro')}</p>
                        </div>
                        <div className="space-y-3 max-h-[50vh] overflow-y-auto">
                            {step.diff.onlyThere.map((account) => {
                                const id = accountId(account);
                                return (
                                    <div key={`there-${id}`} className="bg-dark-900/60 border border-dark-700 rounded-2xl p-3 space-y-2">
                                        <p className="text-xs text-slate-200">{t('pair.only_computer', { name: account.name, chain: account.chain })}</p>
                                        <div className="flex gap-2">
                                            {option(decisions.onlyThere[id] === 'copy', t('pair.add_to_phone'), () => choose('onlyThere', id, 'copy'))}
                                            {option(decisions.onlyThere[id] === 'remove', t('pair.remove_from_computer'), () => choose('onlyThere', id, 'remove'))}
                                        </div>
                                    </div>
                                );
                            })}
                            {step.diff.onlyHere.map((account) => {
                                const id = accountId(account);
                                return (
                                    <div key={`here-${id}`} className="bg-dark-900/60 border border-dark-700 rounded-2xl p-3 space-y-2">
                                        <p className="text-xs text-slate-200">{t('pair.only_phone', { name: account.name, chain: account.chain })}</p>
                                        <div className="flex gap-2">
                                            {option(decisions.onlyHere[id] === 'copy', t('pair.add_to_computer'), () => choose('onlyHere', id, 'copy'))}
                                            {option(decisions.onlyHere[id] === 'remove', t('pair.remove_from_phone'), () => choose('onlyHere', id, 'remove'))}
                                        </div>
                                    </div>
                                );
                            })}
                            {step.diff.conflicts.map((conflict) => (
                                <div key={conflict.id} className="bg-dark-900/60 border border-yellow-500/30 rounded-2xl p-3 space-y-2">
                                    <p className="text-xs text-slate-200">{t('pair.key_differs', { name: conflict.name, chain: conflict.chain, key: keyName(conflict.field) })}</p>
                                    <div className="flex gap-2">
                                        {option(decisions.conflicts[conflict.id] === 'here', t('pair.use_phone_key'), () => choose('conflicts', conflict.id, 'here'))}
                                        {option(decisions.conflicts[conflict.id] === 'there', t('pair.use_computer_key'), () => choose('conflicts', conflict.id, 'there'))}
                                        {option(decisions.conflicts[conflict.id] === 'keep', t('pair.keep_both'), () => choose('conflicts', conflict.id, 'keep'))}
                                    </div>
                                </div>
                            ))}
                        </div>
                        {step.diff.keysToComplete > 0 && <p className="text-xs text-slate-400">{t('pair.keys_auto', { count: step.diff.keysToComplete })}</p>}
                        {removing && <p className="text-xs text-yellow-400">{t('pair.remove_warning')}</p>}
                        <div className="flex gap-3">
                            <button onClick={onClose} className="flex-1 py-4 rounded-2xl bg-dark-700 text-slate-300 font-bold text-sm">{t('pair.cancel')}</button>
                            <button onClick={() => apply(step.there, decisions)} className="flex-1 py-4 rounded-2xl bg-purple-600 text-white font-black text-sm">{t('pair.apply')}</button>
                        </div>
                    </>
                )}

                {step.name === 'done' && (
                    <>
                        <p className="font-black text-green-400 uppercase tracking-widest text-sm text-center">{t('pair.done_title')}</p>
                        {step.inSync ? <p className="text-sm text-slate-300 text-center">{t('pair.in_sync')}</p> : <PairSummary summary={step.summary} />}
                    </>
                )}

                {step.name === 'failed' && <p className="text-sm text-red-400 text-center">{step.message}</p>}

                {step.name !== 'review' && step.name !== 'checking' && step.name !== 'applying' && (
                    <button onClick={onClose} className="w-full py-3 rounded-2xl bg-dark-700 text-slate-300 font-bold text-sm">
                        {t(step.name === 'done' ? 'pair.done_close' : 'pair.cancel')}
                    </button>
                )}
            </div>
        </div>
    );
};
