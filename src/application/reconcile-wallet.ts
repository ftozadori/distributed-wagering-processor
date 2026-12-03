import { Money, type MoneyProps } from '../domain/money';
import { WalletNotFoundError } from './errors';
import type { WalletQueries } from './ports/wallet-queries';
import { requireUuid } from './validation';

export interface ReconciliationReport {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

export class ReconcileWallet {
  constructor(
    private readonly queries: WalletQueries,
    private readonly onDivergence: (report: ReconciliationReport) => void = () => {},
  ) {}

  async execute(walletId: string): Promise<ReconciliationReport> {
    const id = requireUuid(walletId, 'walletId');
    const snap = await this.queries.reconciliationSnapshot(id);
    if (!snap) throw new WalletNotFoundError(id);

    const money = (amount: string) => Money.from({ amount, currency: snap.currency });
    const stored = money(snap.storedBalance);
    const calculated = money(snap.totalCredits).subtract(money(snap.totalDebits));
    const difference = stored.subtract(calculated);

    const report: ReconciliationReport = {
      walletId: id,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent: difference.isZero(),
      checkedEntries: snap.entries,
    };
    if (!report.consistent) this.onDivergence(report);
    return report;
  }
}
