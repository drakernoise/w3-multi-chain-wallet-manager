import React from 'react';
import { SyncSummary } from '../utils/accountSync';
import { useTranslation } from '../contexts/LanguageContext';

// PairSummary lists what a pairing changed on each device, in the same words on both.
export const PairSummary: React.FC<{ summary: SyncSummary }> = ({ summary }) => {
    const { t } = useTranslation();
    const lines: string[] = [];
    if (summary.addedHere || summary.removedHere) {
        lines.push(t('pair.summary_phone', { added: summary.addedHere, removed: summary.removedHere }));
    }
    if (summary.addedThere || summary.removedThere) {
        lines.push(t('pair.summary_computer', { added: summary.addedThere, removed: summary.removedThere }));
    }
    if (summary.keysCompleted || summary.keysReplaced) {
        lines.push(t('pair.summary_keys', { completed: summary.keysCompleted, replaced: summary.keysReplaced }));
    }
    if (lines.length === 0) lines.push(t('pair.summary_none'));

    return (
        <ul className="w-full space-y-1 text-xs text-slate-300 text-left">
            {lines.map((line) => (
                <li key={line} className="flex gap-2"><span className="text-green-400">•</span>{line}</li>
            ))}
        </ul>
    );
};
