import { db } from "@/lib/db";
import {
  calculateFiMetrics,
  sumInvestments,
  trailingTwelveMonthSpending,
  type FiTransaction,
} from "@/lib/fi";
import {
  matchesPersonFilter,
  personFilteredAmount,
  resolveSplitPercents,
  splitAmounts,
  type PersonFilter,
  type SplitRow,
} from "@/lib/splits";
import {
  addPaychecks,
  emptyPaycheck,
  monthlySavings,
  netIncome,
  type Paycheck,
} from "@/lib/income";
import { accountLabel, ASSET_LABELS, LIABILITY_LABELS } from "@/lib/utils";
import { groupForType, NET_WORTH_GROUPS, type NetWorthGroupKey } from "@/lib/net-worth-groups";
import type { Prisma } from "@/generated/prisma/client";

export type { PersonFilter };

export type DashboardFilters = {
  person?: PersonFilter;
  startDate?: Date;
  endDate?: Date;
  categoryId?: string;
  accountId?: string;
  tag?: string;
  minAmount?: number;
  maxAmount?: number;
  search?: string;
};

/** Reads the filter set shared by the dashboards and the transaction list. */
export function filtersFromSearchParams(
  searchParams: URLSearchParams,
): DashboardFilters {
  const number = (key: string) => {
    const raw = searchParams.get(key);
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const date = (key: string) => {
    const raw = searchParams.get(key);
    return raw ? new Date(`${raw}T00:00:00.000Z`) : undefined;
  };

  const person = searchParams.get("person");

  return {
    person: person && person !== "COMBINED" ? person : "COMBINED",
    startDate: date("startDate"),
    endDate: date("endDate"),
    categoryId: searchParams.get("categoryId") ?? undefined,
    accountId: searchParams.get("accountId") ?? undefined,
    tag: searchParams.get("tag") ?? undefined,
    minAmount: number("minAmount"),
    maxAmount: number("maxAmount"),
    search: searchParams.get("search") ?? undefined,
  };
}

function buildTransactionWhere(filters: DashboardFilters): Prisma.TransactionWhereInput {
  const where: Prisma.TransactionWhereInput = {};

  if (filters.startDate || filters.endDate) {
    where.date = {};
    if (filters.startDate) where.date.gte = filters.startDate;
    if (filters.endDate) where.date.lte = filters.endDate;
  }

  if (filters.categoryId) where.categoryId = filters.categoryId;
  if (filters.accountId) where.accountId = filters.accountId;

  if (filters.tag) {
    where.tags = {
      some: {
        tag: {
          name: { equals: filters.tag, mode: "insensitive" },
        },
      },
    };
  }

  if (filters.minAmount != null || filters.maxAmount != null) {
    where.amount = {};
    if (filters.minAmount != null) where.amount.gte = filters.minAmount;
    if (filters.maxAmount != null) where.amount.lte = filters.maxAmount;
  }

  if (filters.search) {
    where.OR = [
      { description: { contains: filters.search, mode: "insensitive" } },
      { notes: { contains: filters.search, mode: "insensitive" } },
    ];
  }

  return where;
}

function monthKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function getActivePeople() {
  return db.person.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
}

export async function getTransactionsWithDetails(filters: DashboardFilters = {}) {
  return db.transaction.findMany({
    where: buildTransactionWhere(filters),
    include: {
      account: {
        include: { splits: true, company: { select: { name: true, logo: true } } },
      },
      category: true,
      splits: true,
      tags: { include: { tag: true } },
    },
    orderBy: { date: "desc" },
  });
}

type DetailedTransaction = Awaited<
  ReturnType<typeof getTransactionsWithDetails>
>[number];

function toSplitRows(rows: { personId: string; percent: number }[]): SplitRow[] {
  return rows.map((row) => ({ personId: row.personId, percent: row.percent }));
}

export function mapTransactionAmounts(
  transactions: DetailedTransaction[],
  activePersonIds: string[],
  person: PersonFilter = "COMBINED",
) {
  return transactions.map((transaction) => {
    const amount = Number(transaction.amount);
    const splits = resolveSplitPercents(
      toSplitRows(transaction.splits),
      transaction.account ? toSplitRows(transaction.account.splits) : null,
      activePersonIds,
    );
    const amounts = splitAmounts(amount, splits);

    return {
      ...transaction,
      amount,
      splits,
      amounts,
      hasOverride: transaction.splits.length > 0,
      filteredAmount: personFilteredAmount(person, amount, amounts),
    };
  });
}

/** Excluded on its own, or through its category. */
function isExcludedFromSpending(transaction: {
  excludedFromSpending: boolean;
  category: { excludedFromSpending: boolean } | null;
}) {
  return transaction.excludedFromSpending || Boolean(transaction.category?.excludedFromSpending);
}

/**
 * Transaction list for the expenses table: resolved per-person amounts, and
 * when a person filter is active, only rows that person has a share of.
 */
export async function getTransactionList(filters: DashboardFilters = {}) {
  const person = filters.person ?? "COMBINED";
  const [transactions, people] = await Promise.all([
    getTransactionsWithDetails(filters),
    getActivePeople(),
  ]);

  const activePersonIds = people.map((entry) => entry.id);

  return mapTransactionAmounts(transactions, activePersonIds, person)
    .filter((transaction) => matchesPersonFilter(person, transaction.amounts))
    .map((transaction) => ({
      id: transaction.id,
      date: transaction.date,
      description: transaction.description,
      notes: transaction.notes,
      amount: transaction.amount,
      isManual: transaction.isManual,
      hasOverride: transaction.hasOverride,
      excludedFromSpending: transaction.excludedFromSpending,
      account: transaction.account
        ? {
            id: transaction.account.id,
            name: transaction.account.name,
            nickname: transaction.account.nickname,
            company: transaction.account.company,
          }
        : null,
      category: transaction.category
        ? {
            id: transaction.category.id,
            name: transaction.category.name,
            excludedFromSpending: transaction.category.excludedFromSpending,
          }
        : null,
      tags: transaction.tags.map((link) => link.tag.name),
      splits: transaction.splits,
      amounts: transaction.amounts,
      filteredAmount: transaction.filteredAmount,
    }));
}

export async function getSpendingDashboard(filters: DashboardFilters = {}) {
  const person = filters.person ?? "COMBINED";
  const [transactions, people] = await Promise.all([
    getTransactionsWithDetails(filters),
    getActivePeople(),
  ]);

  const activePersonIds = people.map((entry) => entry.id);
  const mapped = mapTransactionAmounts(transactions, activePersonIds, person)
    .filter((transaction) => !isExcludedFromSpending(transaction));

  const monthlyMap = new Map<string, number>();
  const categoryMap = new Map<string, number>();
  const accountMap = new Map<string, number>();
  const personTotals = new Map<string, number>(
    people.map((entry) => [entry.id, 0]),
  );

  for (const transaction of mapped) {
    const monthKey = `${transaction.date.getUTCFullYear()}-${String(transaction.date.getUTCMonth() + 1).padStart(2, "0")}`;
    monthlyMap.set(
      monthKey,
      (monthlyMap.get(monthKey) ?? 0) - transaction.filteredAmount,
    );

    const categoryName = transaction.category?.name ?? "Uncategorized";
    categoryMap.set(
      categoryName,
      (categoryMap.get(categoryName) ?? 0) - transaction.filteredAmount,
    );

    // The chart is labelled the way the account is labelled everywhere else.
    const accountName = accountLabel(transaction.account);
    accountMap.set(
      accountName,
      (accountMap.get(accountName) ?? 0) - transaction.filteredAmount,
    );

    for (const [personId, personAmount] of Object.entries(transaction.amounts)) {
      personTotals.set(personId, (personTotals.get(personId) ?? 0) - personAmount);
    }
  }

  const monthlySpending = Array.from(monthlyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, total]) => ({ month, total }));

  // Annualised run rate, not a total. The current month is still accumulating,
  // so including it would drag the average down and understate the projection;
  // it only counts when it's the sole month of data.
  const nowKey = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, "0")}`;
  const completeMonths = monthlySpending.filter((item) => item.month !== nowKey);
  const basis = completeMonths.length > 0 ? completeMonths : monthlySpending;
  const projectedAnnualSpend =
    basis.length > 0
      ? (basis.reduce((sum, item) => sum + item.total, 0) / basis.length) * 12
      : 0;

  const yoyMap = new Map<number, number>();
  for (const item of monthlySpending) {
    const year = Number(item.month.slice(0, 4));
    yoyMap.set(year, (yoyMap.get(year) ?? 0) + item.total);
  }

  const personNames = new Map(people.map((entry) => [entry.id, entry.name]));

  return {
    totalSpending: mapped.reduce((sum, tx) => sum - tx.filteredAmount, 0),
    projectedAnnualSpend,
    projectionMonths: basis.length,
    monthlySpending,
    spendingByCategory: Array.from(categoryMap.entries())
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total),
    spendingByAccount: Array.from(accountMap.entries())
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total),
    spendingByPerson: Array.from(personTotals.entries())
      .map(([personId, total]) => ({
        name: personNames.get(personId) ?? "Unknown",
        total,
      }))
      .filter((entry) => entry.total !== 0),
    yearOverYear: Array.from(yoyMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([year, total]) => ({ year: String(year), total })),
  };
}

/**
 * Every month's spending by category and person, regardless of the page's date
 * range. Each person's row is their share, so a category's rows add up to its
 * total; a person filter keeps just their share.
 */
export async function getSpendingByCategoryMonth(person: PersonFilter = "COMBINED") {
  const [transactions, people] = await Promise.all([
    getTransactionsWithDetails({}),
    getActivePeople(),
  ]);

  // Keyed by category name, then person id ("" when nobody is assigned).
  const byCategory = new Map<string, Map<string, Map<string, number>>>();

  for (const transaction of mapTransactionAmounts(
    transactions,
    people.map((entry) => entry.id),
    person,
  )) {
    if (isExcludedFromSpending(transaction)) continue;

    const key = monthKey(transaction.date);
    const category = transaction.category?.name ?? "Uncategorized";
    const byPerson = byCategory.get(category) ?? new Map<string, Map<string, number>>();
    const shares = Object.entries(transaction.amounts).filter(
      ([personId]) => person === "COMBINED" || personId === person,
    );
    if (shares.length === 0 && person === "COMBINED") shares.push(["", transaction.amount]);

    for (const [personId, share] of shares) {
      const months = byPerson.get(personId) ?? new Map<string, number>();
      months.set(key, (months.get(key) ?? 0) - share);
      byPerson.set(personId, months);
    }
    byCategory.set(category, byPerson);
  }

  return Array.from(byCategory.entries()).flatMap(([category, byPerson]) =>
    Array.from(byPerson.entries()).map(([personId, months]) => ({
      category,
      personId: personId || null,
      months: Object.fromEntries(months),
    })),
  );
}

export async function getIncomeDashboard(filters: DashboardFilters = {}) {
  const where: Prisma.IncomeWhereInput = {};

  if (filters.startDate || filters.endDate) {
    where.date = {};
    if (filters.startDate) where.date.gte = filters.startDate;
    if (filters.endDate) where.date.lte = filters.endDate;
  }

  if (filters.person && filters.person !== "COMBINED") {
    where.personId = filters.person;
  }

  const paycheckWhere: Prisma.MonthlyIncomeWhereInput = {};
  if (filters.startDate || filters.endDate) {
    paycheckWhere.date = {};
    if (filters.startDate) paycheckWhere.date.gte = filters.startDate;
    if (filters.endDate) paycheckWhere.date.lte = filters.endDate;
  }
  if (filters.person && filters.person !== "COMBINED") {
    paycheckWhere.personId = filters.person;
  }

  const [income, paychecks, spending] = await Promise.all([
    db.income.findMany({
      where,
      include: { person: true },
      orderBy: { date: "desc" },
    }),
    db.monthlyIncome.findMany({
      where: paycheckWhere,
      include: { person: { select: { name: true } } },
    }),
    getSpendingDashboard(filters),
  ]);

  const monthlyMap = new Map<string, number>();
  const personMap = new Map<string, number>();
  /// Month, then person id, so the chart can show a bar per person.
  const personMonthMap = new Map<string, Map<string, number>>();
  const addPersonMonth = (key: string, personId: string, amount: number) => {
    const byPerson = personMonthMap.get(key) ?? new Map<string, number>();
    byPerson.set(personId, (byPerson.get(personId) ?? 0) + amount);
    personMonthMap.set(key, byPerson);
  };

  // Paycheck net plus ad-hoc income: what actually arrived, from both sources.
  for (const entry of paychecks) {
    const net = netIncome({
      grossIncome: Number(entry.grossIncome),
      medical: Number(entry.medical),
      dentalVision: Number(entry.dentalVision),
      retirement401k: Number(entry.retirement401k),
      hsa: Number(entry.hsa),
      taxes: Number(entry.taxes),
    });
    const key = monthKey(entry.date);
    monthlyMap.set(key, (monthlyMap.get(key) ?? 0) + net);
    personMap.set(entry.person.name, (personMap.get(entry.person.name) ?? 0) + net);
    addPersonMonth(key, entry.personId, net);
  }

  for (const entry of income) {
    const amount = Number(entry.amount);
    const key = monthKey(entry.date);
    monthlyMap.set(key, (monthlyMap.get(key) ?? 0) + amount);
    personMap.set(entry.person.name, (personMap.get(entry.person.name) ?? 0) + amount);
    addPersonMonth(key, entry.personId, amount);
  }

  const monthlyIncome = Array.from(monthlyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, total]) => ({ month, total }));

  const annualMap = new Map<string, number>();
  for (const item of monthlyIncome) {
    const year = item.month.slice(0, 4);
    annualMap.set(year, (annualMap.get(year) ?? 0) + item.total);
  }

  const totalIncome = Array.from(monthlyMap.values()).reduce(
    (sum, value) => sum + value,
    0,
  );

  // Compare across every month that has either income or spending, so a month
  // with expenses and no income still shows up.
  const spendingByMonth = new Map(
    spending.monthlySpending.map((item) => [item.month, item.total]),
  );
  const allMonths = Array.from(
    new Set([...monthlyMap.keys(), ...spendingByMonth.keys()]),
  ).sort((a, b) => a.localeCompare(b));

  return {
    totalIncome,
    monthlyIncome,
    monthlyIncomeByPerson: monthlyIncome.map(({ month }) => ({
      month,
      ...Object.fromEntries(personMonthMap.get(month) ?? []),
    })),
    annualIncome: Array.from(annualMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([year, total]) => ({ year, total })),
    incomeByPerson: Array.from(personMap.entries()).map(([name, total]) => ({
      name,
      total,
    })),
    incomeVsExpenses: allMonths.map((month) => ({
      month,
      income: monthlyMap.get(month) ?? 0,
      expenses: spendingByMonth.get(month) ?? 0,
    })),
  };
}

/**
 * Net worth, optionally narrowed to one person's accounts.
 *
 * A person sees only the accounts they hold. Jointly held ones (personId null)
 * belong to no single person, so they're reported separately rather than being
 * split by a rule the app has no basis for inventing.
 */
export async function getNetWorthDashboard(person: PersonFilter = "COMBINED") {
  const snapshots = await db.netWorthSnapshot.findMany({
    include: { balances: true },
    orderBy: { month: "asc" },
  });

  const mine = (balance: { personId: string | null }) =>
    person === "COMBINED" ? true : balance.personId === person;

  const timeline = snapshots.map((snapshot) => {
    const balances = snapshot.balances.filter(mine);
    const assets = balances
      .filter((balance) => balance.assetType)
      .reduce((sum, balance) => sum + Number(balance.amount), 0);
    const liabilities = balances
      .filter((balance) => balance.liabilityType)
      .reduce((sum, balance) => sum + Number(balance.amount), 0);

    return {
      month: snapshot.month.toISOString().slice(0, 7),
      netWorth: assets - liabilities,
      assets,
      liabilities,
    };
  });

  const latest = snapshots.at(-1);
  const allocationMap = new Map<string, number>();
  // Category totals by holder feed the person-filtered latest-balance chart.
  const byCategory = new Map<string, Map<string, number>>();
  const holders = new Set<string>();
  let jointNetWorth = 0;

  const people = await getActivePeople();
  const personNames = new Map(people.map((entry) => [entry.id, entry.name]));

  if (latest) {
    for (const balance of latest.balances) {
      if (balance.personId === null) {
        jointNetWorth +=
          balance.assetType ? Number(balance.amount) : -Number(balance.amount);
      }

      if (balance.assetType) {
        const holder = balance.personId
          ? (personNames.get(balance.personId) ?? "Unknown")
          : "Combined";
        holders.add(holder);
        const category = byCategory.get(balance.assetType) ?? new Map<string, number>();
        category.set(holder, (category.get(holder) ?? 0) + Number(balance.amount));
        byCategory.set(balance.assetType, category);
      }

      if (!mine(balance) || !balance.assetType) continue;
      allocationMap.set(
        balance.assetType,
        (allocationMap.get(balance.assetType) ?? 0) + Number(balance.amount),
      );
    }
  }

  // Person order first, then jointly held, so the bars keep a stable order
  // rather than following whatever the snapshot happened to list first.
  const holderOrder = [
    ...people.map((entry) => entry.name).filter((name) => holders.has(name)),
    ...(holders.has("Combined") ? ["Combined"] : []),
  ];

  const chartHolderOrder = person === "COMBINED"
    ? holderOrder
    : holderOrder.filter((holder) => holder === personNames.get(person));

  const categoriesByPerson = Array.from(byCategory.entries())
    .map(([category, amounts]) => ({
      name: category,
      total: chartHolderOrder.reduce((sum, holder) => sum + (amounts.get(holder) ?? 0), 0),
      ...Object.fromEntries(chartHolderOrder.map((who) => [who, amounts.get(who) ?? 0])),
    }))
    .sort((a, b) => b.total - a.total);

  return {
    timeline,
    allocation: Array.from(allocationMap.entries()).map(([name, total]) => ({
      name,
      total,
    })),
    categoriesByPerson,
    accountHolders: chartHolderOrder,
    latestNetWorth: timeline.at(-1)?.netWorth ?? 0,
    /// Held by the household rather than any one person; excluded from a
    /// person view, so the page can say so instead of quietly losing it.
    jointNetWorth,
  };
}

/**
 * Home page: net worth by group over time, plus every account in the latest
 * snapshot with its recent history. Person filtering matches the net worth
 * dashboard — jointly held accounts only appear under Combined.
 */
export async function getHomeDashboard(person: PersonFilter = "COMBINED") {
  const snapshots = await db.netWorthSnapshot.findMany({
    include: {
      balances: {
        include: {
          person: { select: { id: true, name: true } },
          account: {
            select: { name: true, nickname: true, company: { select: { name: true, logo: true } } },
          },
        },
      },
    },
    orderBy: { month: "asc" },
  });

  const mine = (balance: { personId: string | null }) =>
    person === "COMBINED" ? true : balance.personId === person;
  const accountKey = (balance: { accountId: string | null; accountName: string; personId: string | null }) =>
    balance.accountId ?? `${balance.accountName}|${balance.personId ?? ""}`;

  const timeline = snapshots.map((snapshot) => {
    const groups = Object.fromEntries(NET_WORTH_GROUPS.map((group) => [group.key, 0])) as Record<NetWorthGroupKey, number>;
    let assets = 0;
    let liabilities = 0;
    for (const balance of snapshot.balances.filter(mine)) {
      const amount = Number(balance.amount);
      const group = groupForType(balance.assetType ?? balance.liabilityType);
      if (group) groups[group] += amount;
      if (balance.assetType) assets += amount;
      else liabilities += amount;
    }
    return {
      month: snapshot.month.toISOString().slice(0, 7),
      ...groups,
      assets,
      liabilities,
      netWorth: assets - liabilities,
    };
  });

  // Per-account amount by month, for sparklines and month-over-month change.
  const history = new Map<string, Map<string, number>>();
  for (const snapshot of snapshots) {
    const month = snapshot.month.toISOString().slice(0, 7);
    for (const balance of snapshot.balances.filter(mine)) {
      const key = accountKey(balance);
      const amounts = history.get(key) ?? new Map<string, number>();
      amounts.set(month, Number(balance.amount));
      history.set(key, amounts);
    }
  }

  const latest = snapshots.at(-1);
  const months = timeline.map((entry) => entry.month);
  const latestMonth = months.at(-1) ?? null;
  const previousMonth = months.at(-2) ?? null;
  const recentMonths = months.slice(-12);

  const accounts = (latest?.balances ?? []).filter(mine).map((balance) => {
    const type = balance.assetType ?? balance.liabilityType ?? "";
    const amounts = history.get(accountKey(balance))!;
    return {
      key: accountKey(balance),
      name: balance.account ? accountLabel(balance.account) : balance.accountName,
      company: balance.account?.company?.name ?? null,
      logo: balance.account?.company?.logo ?? null,
      typeLabel: balance.assetType ? ASSET_LABELS[type] : LIABILITY_LABELS[type],
      group: groupForType(type),
      person: balance.person,
      balance: Number(balance.amount),
      previous: previousMonth ? (amounts.get(previousMonth) ?? null) : null,
      history: recentMonths
        .filter((month) => amounts.has(month))
        .map((month) => ({ month, amount: amounts.get(month)! })),
    };
  });

  return {
    latestMonth,
    previousMonth,
    timeline,
    groups: NET_WORTH_GROUPS.map((group) => ({
      key: group.key,
      label: group.label,
      kind: group.kind,
      total: timeline.at(-1)?.[group.key] ?? 0,
      previous: timeline.at(-2)?.[group.key] ?? null,
      accounts: accounts
        .filter((account) => account.group === group.key)
        .sort((a, b) => b.balance - a.balance),
    })).filter((group) => group.accounts.length > 0),
  };
}

/**
 * FI progress, optionally for one person.
 *
 * Their annual spending is their share of each transaction (per the account and
 * transaction splits), and their investments are the accounts they hold —
 * jointly held investments are reported separately rather than divided.
 */
export async function getFiDashboard(person: PersonFilter = "COMBINED") {
  const [settings, excludedCategories, transactions, snapshots, people] =
    await Promise.all([
      db.appSettings.findUnique({ where: { id: "default" } }),
      db.category.findMany({
        where: { OR: [{ excludedFromFi: true }, { excludedFromSpending: true }] },
        select: { id: true },
      }),
      getTransactionsWithDetails({}),
      db.netWorthSnapshot.findMany({
        include: { balances: true },
        orderBy: { month: "asc" },
      }),
      getActivePeople(),
    ]);

  const excludedIds = new Set(excludedCategories.map((category) => category.id));
  const activePersonIds = people.map((entry) => entry.id);

  // filteredAmount is the whole amount for Combined and this person's share
  // otherwise, so the same code path serves both.
  const fiTransactions: FiTransaction[] = mapTransactionAmounts(
    transactions,
    activePersonIds,
    person,
  )
    .filter((transaction) => !transaction.excludedFromSpending)
    .map((transaction) => ({
      date: transaction.date,
      amount: -transaction.filteredAmount,
      categoryId: transaction.categoryId,
    }));

  const withdrawalRate = Number(settings?.withdrawalRate ?? 0.04);
  const annualSpending = trailingTwelveMonthSpending(
    fiTransactions,
    excludedIds,
    new Date(),
  );

  const held = (balances: { personId: string | null }[]) =>
    person === "COMBINED"
      ? balances
      : balances.filter((balance) => balance.personId === person);

  const latestSnapshot = snapshots.at(-1);
  const currentInvestments = latestSnapshot
    ? sumInvestments(held(latestSnapshot.balances) as typeof latestSnapshot.balances)
    : 0;

  const jointInvestments = latestSnapshot
    ? sumInvestments(
        latestSnapshot.balances.filter((balance) => balance.personId === null),
      )
    : 0;

  const metrics = calculateFiMetrics(
    annualSpending,
    currentInvestments,
    withdrawalRate,
  );

  // Each historical point is measured against the spending that was actually
  // trailing that month, not against today's spending.
  const history = snapshots.map((snapshot) => {
    const investments = sumInvestments(
      held(snapshot.balances) as typeof snapshot.balances,
    );
    const spending = trailingTwelveMonthSpending(
      fiTransactions,
      excludedIds,
      snapshot.month,
    );
    const fiNumber = withdrawalRate > 0 ? spending / withdrawalRate : 0;

    return {
      month: snapshot.month.toISOString().slice(0, 7),
      investments,
      annualSpending: spending,
      fiNumber,
      progress: fiNumber > 0 ? investments / fiNumber : 0,
    };
  });

  return {
    ...metrics,
    history,
    excludedCategories: excludedCategories.length,
    /// Investments held by the household rather than any one person. Only
    /// meaningful when a single person is selected.
    jointInvestments: person === "COMBINED" ? 0 : jointInvestments,
  };
}

/**
 * Month-by-month cash flow. Expenses come from the transaction splits, so a
 * person filter shows their share; paychecks and other income are filtered by
 * whose they are.
 */
export async function getCashFlow(person: PersonFilter = "COMBINED") {
  // Everyone's income is loaded so Combined can also break each month out by
  // person without another round trip; the filter is applied in memory.
  const [transactions, people, allPaychecks, allOtherIncome] = await Promise.all([
    getTransactionsWithDetails({}),
    getActivePeople(),
    db.monthlyIncome.findMany({
      include: {
        company: { select: { name: true } },
        person: { select: { name: true } },
      },
    }),
    db.income.findMany({
      select: { date: true, amount: true, personId: true },
    }),
  ]);

  const activePersonIds = people.map((entry) => entry.id);
  const forPerson = <T extends { personId: string }>(rows: T[], who: PersonFilter) =>
    who === "COMBINED" ? rows : rows.filter((row) => row.personId === who);

  const rows = buildCashFlowRows(
    mapTransactionAmounts(transactions, activePersonIds, person),
    forPerson(allPaychecks, person),
    forPerson(allOtherIncome, person),
  );

  // Each person's own month, for the table's breakout. Only Combined needs it:
  // a single person's view already is their breakdown.
  if (person === "COMBINED") {
    const perPerson = people.map((entry) => ({
      personId: entry.id,
      byMonth: new Map(
        buildCashFlowRows(
          mapTransactionAmounts(transactions, activePersonIds, entry.id),
          forPerson(allPaychecks, entry.id),
          forPerson(allOtherIncome, entry.id),
        ).map((row) => [row.month, row]),
      ),
    }));

    for (const row of rows) {
      row.byPerson = perPerson.map(({ personId, byMonth }) => {
        const own = byMonth.get(row.month);
        return {
          personId,
          grossIncome: own?.grossIncome ?? 0,
          otherIncome: own?.otherIncome ?? 0,
          netIncome: own?.netIncome ?? 0,
          retirement401k: own?.retirement401k ?? 0,
          hsa: own?.hsa ?? 0,
          expenses: own?.expenses ?? 0,
          savings: own?.savings ?? 0,
        };
      });
    }
  }

  const totals = rows.reduce(
    (sum, row) => ({
      netIncome: sum.netIncome + row.netIncome,
      expenses: sum.expenses + row.expenses,
      savings: sum.savings + row.savings,
    }),
    { netIncome: 0, expenses: 0, savings: 0 },
  );

  return { rows, totals };
}

export type CashFlowPersonMonth = {
  personId: string;
  grossIncome: number;
  otherIncome: number;
  netIncome: number;
  retirement401k: number;
  hsa: number;
  expenses: number;
  savings: number;
};

type CashFlowPaycheck = Prisma.MonthlyIncomeGetPayload<{
  include: {
    company: { select: { name: true } };
    person: { select: { name: true } };
  };
}>;

/** One row per month, newest first, from already person-filtered inputs. */
function buildCashFlowRows(
  mapped: ReturnType<typeof mapTransactionAmounts>,
  paychecks: CashFlowPaycheck[],
  otherIncome: { date: Date; amount: Prisma.Decimal }[],
) {
  const expensesByMonth = new Map<string, number>();
  const categoriesByMonth = new Map<string, Map<string, number>>();

  for (const transaction of mapped) {
    if (isExcludedFromSpending(transaction)) continue;
    const key = monthKey(transaction.date);
    expensesByMonth.set(
      key,
      (expensesByMonth.get(key) ?? 0) - transaction.filteredAmount,
    );

    const categories = categoriesByMonth.get(key) ?? new Map<string, number>();
    const name = transaction.category?.name ?? "Uncategorized";
    categories.set(name, (categories.get(name) ?? 0) - transaction.filteredAmount);
    categoriesByMonth.set(key, categories);
  }

  const paychecksByMonth = new Map<string, Paycheck>();
  for (const entry of paychecks) {
    const key = monthKey(entry.date);
    paychecksByMonth.set(
      key,
      addPaychecks(paychecksByMonth.get(key) ?? emptyPaycheck(), {
        grossIncome: Number(entry.grossIncome),
        medical: Number(entry.medical),
        dentalVision: Number(entry.dentalVision),
        retirement401k: Number(entry.retirement401k),
        hsa: Number(entry.hsa),
        taxes: Number(entry.taxes),
      }),
    );
  }

  // Two people can both work somewhere called "Meta", and the diagram would
  // silently merge them. Only disambiguate when the collision is real, so the
  // common single-holder case keeps a clean label.
  const holdersByLabel = new Map<string, Set<string>>();
  for (const entry of paychecks) {
    const name = entry.company?.name ?? "Unassigned";
    const holders = holdersByLabel.get(name) ?? new Set<string>();
    holders.add(entry.personId);
    holdersByLabel.set(name, holders);
  }

  const companyLabel = (entry: (typeof paychecks)[number]) => {
    const name = entry.company?.name ?? "Unassigned";
    return (holdersByLabel.get(name)?.size ?? 0) > 1
      ? `${name} (${entry.person.name})`
      : name;
  };

  // personId rides along so the chart can colour each employer by whoever
  // earns there. Disambiguation above guarantees one person per label.
  type CompanyTotal = { total: number; personId: string };
  const companyByMonth = new Map<string, Map<string, CompanyTotal>>();
  for (const entry of paychecks) {
    const key = monthKey(entry.date);
    const byCompany = companyByMonth.get(key) ?? new Map<string, CompanyTotal>();
    const label = companyLabel(entry);
    const running = byCompany.get(label)?.total ?? 0;
    byCompany.set(label, {
      total: running + Number(entry.grossIncome),
      personId: entry.personId,
    });
    companyByMonth.set(key, byCompany);
  }

  const otherByMonth = new Map<string, number>();
  for (const entry of otherIncome) {
    const key = monthKey(entry.date);
    otherByMonth.set(key, (otherByMonth.get(key) ?? 0) + Number(entry.amount));
  }

  const months = Array.from(
    new Set([
      ...expensesByMonth.keys(),
      ...paychecksByMonth.keys(),
      ...otherByMonth.keys(),
    ]),
  ).sort((a, b) => b.localeCompare(a));

  return months.map((month) => {
    const paycheck = paychecksByMonth.get(month) ?? emptyPaycheck();
    const other = otherByMonth.get(month) ?? 0;
    const expenses = expensesByMonth.get(month) ?? 0;
    const net = netIncome(paycheck) + other;

    return {
      month,
      grossIncome: paycheck.grossIncome,
      otherIncome: other,
      netIncome: net,
      expenses,
      retirement401k: paycheck.retirement401k,
      hsa: paycheck.hsa,
      taxes: paycheck.taxes,
      medical: paycheck.medical,
      dentalVision: paycheck.dentalVision,
      savings: monthlySavings(paycheck, other, expenses),
      categories: Array.from(categoriesByMonth.get(month) ?? [])
        .map(([name, total]) => ({ name, total }))
        .sort((a, b) => b.total - a.total),
      incomeByCompany: Array.from(companyByMonth.get(month) ?? [])
        .map(([name, entry]) => ({ name, ...entry }))
        .sort((a, b) => b.total - a.total),
      hasPaycheck: paychecksByMonth.has(month),
      byPerson: undefined as CashFlowPersonMonth[] | undefined,
    };
  });
}

export async function upsertTags(tagNames: string[]) {
  const tags = [];
  for (const name of tagNames) {
    const tag = await db.tag.upsert({
      where: { name },
      update: {},
      create: { name },
    });
    tags.push(tag);
  }
  return tags;
}
