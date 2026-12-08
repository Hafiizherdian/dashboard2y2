'use client';

import { useState, useMemo, useCallback } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ArrowDown, ArrowUpDown, FileDown } from 'lucide-react';
import { tk } from './theme';
import type { DistData, StreakRow, Theme } from './types';

// Non Repeat Order outlet x produk dengan Plan tapi TANPA EC berturut-turut.
// Baris dengan customer_id sama digabung jadi 1 baris, dan kolom
// "Daftar Minggu" diganti kolom W.
// Kolom W yang tampil mengikuti rentang minggu filter utama (weekStart–weekEnd).
//
// SIMBOL SEL MINGGU:
// - X  (merah)   : minggu itu masuk streak Plan tanpa EC.
// - ✓  (hijau)   : tidak masuk streak, dan ada EC (order).
// - •  (kuning)  : tidak masuk streak, ada Plan tapi tanpa EC (streak < minStreak).
// - –  (abu-abu) : tidak ada Plan di minggu itu / tidak ada datanya.
// Status ✓ / • / – berasal dari data.noRepeatWeekly (customer_id × produk × minggu).
//
// SORT HEADER:
// Klik header untuk mengurutkan. Siklus: arah pertama → arah kebalikan → reset
// ke urutan default (Salesman → Customer ID → Produk, A–Z).
// - Kolom teks (Salesman, Customer ID, Outlet, Tipe Outlet, Produk): mulai A–Z.
// - Kolom "Total" dan kolom W1..W52: mulai dari terbesar / X dulu.
// Sort murni di client atas baris yang sudah digabung, tidak memicu fetch.
//
// EXPORT EXCEL:
// Tombol export (ikon FileDown) tampil di tab bar, di kanan deretan tab, hanya saat tab ini aktif.
// Dirender lewat portal ke slot `exportTarget` dari DistributionTabs.
// Klik mengunduh .xlsx dengan kolom persis seperti tabel
// (#, Salesman, Customer ID, Outlet, Tipe Outlet, Produk, Total, W{minggu}...),
// mengikuti filter salesman, rentang minggu, dan urutan sort yang sedang tampil.
// Sel minggu memakai simbol yang sama dengan tabel (X / ✓ / • / –).
// Library xlsx di-import dinamis saat tombol diklik supaya tidak membebani bundle awal.
const ALL_WEEKS = Array.from({ length: 52 }, (_, i) => i + 1);

type StreakGroupedRow = {
  key:         string;
  salesman:    string;
  customer_id: string;
  outlet:      string;
  outlet_type: string;
  product:     string;
  weeks:       Set<number>;
};

type StreakSort = { key: string; dir: 'asc' | 'desc' } | null;

type CellState = 'x' | 'ok' | 'idle' | 'none';

const STREAK_SORT_LABEL: Record<string, string> = {
  salesman:    'Salesman',
  customer_id: 'Customer ID',
  outlet:      'Outlet',
  outlet_type: 'Tipe Outlet',
  product:     'Produk',
  total:       'Total',
};

function parseWeeks(r: StreakRow): number[] {
  // Ambil angka dari daftar_minggu (format "W1, W2" / "1,2,3" sama-sama aman)
  const fromList = (r.daftar_minggu ?? '').match(/\d+/g)?.map(Number) ?? [];
  if (fromList.length > 0) return fromList;
  // Fallback: streak itu berurutan, jadi pakai rentang awal–akhir
  const out: number[] = [];
  for (let w = r.minggu_awal; w <= r.minggu_akhir; w++) out.push(w);
  return out;
}

export default function NonRepeatContent({
  data, theme, weekStart, weekEnd, salesmanFilter, exportTarget,
}: {
  data: DistData;
  theme: Theme;
  weekStart: number;
  weekEnd: number;
  salesmanFilter: string;
  // Elemen slot di tab bar (disediakan DistributionTabs). Tombol export dirender ke sini lewat portal.
  exportTarget?: HTMLElement | null;
}) {
  const t = tk[theme];
  // search & minStreak belum punya UI (input-nya sedang dikomentari), tapi tetap ikut memfilter.
  const [search]                  = useState('');
  const [minStreak]               = useState(4);
  const [sort,      setSort]      = useState<StreakSort>(null);
  const [exporting, setExporting] = useState(false);

  // Kolom minggu mengikuti filter utama
  const weekCols = useMemo(
    () => ALL_WEEKS.filter(w => w >= weekStart && w <= weekEnd),
    [weekStart, weekEnd]
  );

  const all = useMemo(
    () => salesmanFilter
      ? (data.noRepeatStreak ?? []).filter(r => r.salesman === salesmanFilter)
      : (data.noRepeatStreak ?? []),
    [data.noRepeatStreak, salesmanFilter]
  );

  // Index status mingguan: "customer_id||produk" → (minggu → { plan, ec })
  const weekly = useMemo(() => {
    const m = new Map<string, Map<number, { plan: number; ec: number }>>();
    (data.noRepeatWeekly ?? []).forEach(r => {
      const k = `${r.customer_id}||${r.product || ''}`;
      if (!m.has(k)) m.set(k, new Map());
      const wk = m.get(k)!;
      const cur = wk.get(r.week_num) ?? { plan: 0, ec: 0 };
      wk.set(r.week_num, { plan: cur.plan + r.plan, ec: cur.ec + r.ec });
    });
    return m;
  }, [data.noRepeatWeekly]);

  // 1) filter di level streak (min. minggu + search)
  // 2) gabungkan per customer_id + produk → 1 baris.
  //    Produk beda = baris beda. Streak berbeda dari customer & produk yang sama tetap digabung (minggunya di-union).
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = all.filter(r =>
      r.jumlah_minggu_berturut >= minStreak &&
      (!q ||
        (r.outlet      ?? '').toLowerCase().includes(q) ||
        (r.product     ?? '').toLowerCase().includes(q) ||
        (r.customer_id ?? '').toLowerCase().includes(q))
    );

    const map = new Map<string, StreakGroupedRow>();

    filtered.forEach(r => {
      const key = `${r.customer_id || r.outlet}||${r.product || ''}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          salesman:    r.salesman ?? '',
          customer_id: r.customer_id,
          outlet:      r.outlet,
          outlet_type: r.outlet_type,
          product:     r.product,
          weeks:       new Set(),
        });
      }
      parseWeeks(r).forEach(w => map.get(key)!.weeks.add(w));
    });

    // Urutan default: baris customer yang sama berdekatan
    return Array.from(map.values()).sort((a, b) =>
      (a.salesman ?? '').localeCompare(b.salesman ?? '') ||
      (a.customer_id ?? '').localeCompare(b.customer_id ?? '') ||
      (a.product ?? '').localeCompare(b.product ?? '')
    );
  }, [all, search, minStreak]);

  // Jumlah minggu streak yang tampil di kolom (hanya dalam rentang filter minggu)
  const countInRange = useCallback(
    (weeks: Set<number>) => weekCols.reduce((n, w) => n + (weeks.has(w) ? 1 : 0), 0),
    [weekCols]
  );

  // Klik header: arah pertama → arah kebalikan → reset ke default.
  const handleSort = (key: string, firstDir: 'asc' | 'desc' = 'asc') => {
    setSort(prev => {
      if (!prev || prev.key !== key) return { key, dir: firstDir };
      if (prev.dir === firstDir)     return { key, dir: firstDir === 'asc' ? 'desc' : 'asc' };
      return null;
    });
  };

  // Sort di client atas baris yang sudah digabung. Array.sort stabil, jadi baris yang nilainya sama tetap mengikuti urutan default (Salesman → Customer ID → Produk).
  const sortedRows = useMemo(() => {
    if (!sort) return rows;
    const mul = sort.dir === 'asc' ? 1 : -1;
    const cmpStr = (x?: string, y?: string) =>
      (x ?? '').localeCompare(y ?? '', 'id', { numeric: true, sensitivity: 'base' });

    return [...rows].sort((a, b) => {
      let c = 0;
      if (sort.key.startsWith('w:')) {
        const w = Number(sort.key.slice(2));
        c = (a.weeks.has(w) ? 1 : 0) - (b.weeks.has(w) ? 1 : 0);
      } else if (sort.key === 'total') {
        c = countInRange(a.weeks) - countInRange(b.weeks);
      } else {
        c = cmpStr((a as any)[sort.key], (b as any)[sort.key]);
      }
      return c * mul;
    });
  }, [rows, sort, countInRange]);

  // Status sel minggu: X (streak) / ✓ (ada EC) / • (plan tanpa EC, streak pendek) / – (tidak ada plan)
  const cellState = (r: StreakGroupedRow, w: number): CellState => {
    if (r.weeks.has(w)) return 'x';
    const s = weekly.get(r.key)?.get(w);
    if (!s) return 'none';
    if (s.ec > 0)   return 'ok';
    if (s.plan > 0) return 'idle';
    return 'none';
  };

  const CELL = {
    x:    { bg: 'rgba(239,68,68,0.2)',   color: t.negText,   txt: 'X', tip: 'Plan tanpa EC' },
    ok:   { bg: 'rgba(16,185,129,0.15)', color: '#10b981',   txt: '✓', tip: 'Ada EC' },
    idle: { bg: 'rgba(245,158,11,0.15)', color: '#f59e0b',   txt: '•', tip: 'Plan tanpa EC, repeat < min. minggu' },
    none: { bg: '',                      color: t.textFaint, txt: '–', tip: 'Tanpa Plan' },
  } as const;

  // Export ke Excel: kolom sama persis dengan tabel, baris mengikuti filter + sort yang sedang tampil.
  const handleExport = async () => {
    if (sortedRows.length === 0 || exporting) return;
    setExporting(true);
    try {
      const mod: any = await import('xlsx-js-style');
      const XLSX = mod.default ?? mod;

      const header = [
        '#', 'Salesman', 'Customer ID', 'Outlet', 'Tipe Outlet', 'Produk', 'Total',
        ...weekCols.map(w => `W${w}`),
      ];
      const body = sortedRows.map((r, i) => [
        i + 1,
        r.salesman    || '—',
        r.customer_id || '—',
        r.outlet      || '',
        r.outlet_type || '',
        r.product     || '—',
        countInRange(r.weeks),
        ...weekCols.map(w => CELL[cellState(r, w)].txt),
      ]);

      const ws = XLSX.utils.aoa_to_sheet([header, ...body]);
      const headerStyle = (center: boolean) => ({
        fill:      { patternType: 'solid', fgColor: { rgb: 'FDEE8F' } },
        font:      { bold: true, sz: 10, color: { rgb: '1F2937' } },
        alignment: { horizontal: center ? 'center' : 'left', vertical: 'center' },
        border:    { bottom: { style: 'thin', color: { rgb: 'C9B84A' } } },
      });
      header.forEach((_, c) => {
        const addr = XLSX.utils.encode_cell({ r: 0, c });
        if (ws[addr]) ws[addr].s = headerStyle(c >= 6); // kolom Total & W.. rata tengah
      });
      const WEEK_START_COL = 7;
      sortedRows.forEach((r, ri) => {
        weekCols.forEach((w, wi) => {
          const addr = XLSX.utils.encode_cell({ r: ri + 1, c: WEEK_START_COL + wi });
          const cell = ws[addr];
          if (!cell) return;
          const st = cellState(r, w);
          const fill  = st === 'x' ? 'FEE2E2' : st === 'ok' ? 'D1FAE5' : st === 'idle' ? 'FEF3C7' : null;
          const color = st === 'x' ? 'DC2626' : st === 'ok' ? '059669' : st === 'idle' ? 'D97706' : '9CA3AF';
          cell.s = {
            ...(fill ? { fill: { patternType: 'solid', fgColor: { rgb: fill } } } : {}),
            font: { bold: true, sz: 10, color: { rgb: color } },
            alignment: { horizontal: 'center' },
          };
        });
      });
      ws['!rows'] = [{ hpt: 22 }]; // tinggi baris header
      ws['!cols'] = [
        { wch: 5 }, { wch: 22 }, { wch: 16 }, { wch: 32 }, { wch: 18 }, { wch: 28 }, { wch: 8 },
        ...weekCols.map(() => ({ wch: 5 })),
      ];
      if (ws['!ref']) ws['!autofilter'] = { ref: ws['!ref'] };

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Non Repeat Order');

      const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
      const date = new Date().toISOString().slice(0, 10);

      // Area yang ada di data (sudah mengikuti filter area + hak akses user dari server)
      const areas = Array.from(
        new Set(all.map(r => r.area).filter((a): a is string => !!a))
      ).sort();
      const areaLabel =
        areas.length === 0 ? 'semua-area'
        : areas.length <= 3 ? areas.map(safe).join('+')
        : `${areas.length}-area`;

      const filename = [
        'non-repeat-order',
        areaLabel,
        `W${weekStart}-W${weekEnd}`,
        salesmanFilter ? safe(salesmanFilter) : 'semua-salesman',
        date,
      ].join('_') + '.xlsx';

      XLSX.writeFile(wb, filename);
    } catch (err) {
      console.error('[non-repeat] export gagal', err);
      alert('Gagal export Excel. Coba lagi.');
    } finally {
      setExporting(false);
    }
  };

  // Lebar kolom sticky (kiri)
  const W_NO = 36, W_SAL = 130, W_CUST = 120, W_OUT = 150, W_TYPE = 130, W_PROD = 150, W_TOTAL = 52;
  const stickyBase = { position: 'sticky' as const, background: t.cardBg };
  const thBase = {
    padding: '8px 12px', fontSize: 9, fontWeight: 700,
    textTransform: 'uppercase' as const, letterSpacing: '0.07em',
    color: t.tableHeadText, borderBottom: `1px solid ${t.border}`,
    whiteSpace: 'nowrap' as const, position: 'sticky' as const,
    top: 0, background: t.tableHeadBg,
  };

  // Ikon indikator sort. `compact` = header sempit (kolom minggu): ikon hanya muncul saat aktif.
  const sortIcon = (key: string, compact = false) => {
    const active = sort?.key === key;
    if (!active) {
      return compact ? null : <ArrowUpDown size={9} style={{ opacity: 0.4, flexShrink: 0 }} />;
    }
    return sort!.dir === 'asc'
      ? <ArrowUp   size={10} style={{ flexShrink: 0 }} />
      : <ArrowDown size={10} style={{ flexShrink: 0 }} />;
  };

  // Header yang bisa diklik untuk sort.
  const sortableTh = (
    key: string,
    label: ReactNode,
    extra: CSSProperties,
    opts: { firstDir?: 'asc' | 'desc'; compact?: boolean; reactKey?: string | number } = {},
  ) => {
    const { firstDir = 'asc', compact = false, reactKey } = opts;
    const active = sort?.key === key;
    const centered = extra.textAlign === 'center';
    return (
      <th
        key={reactKey}
        onClick={() => handleSort(key, firstDir)}
        title="Klik untuk mengurutkan"
        aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
        style={{ ...thBase, cursor: 'pointer', userSelect: 'none', ...extra }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: compact ? 2 : 4, justifyContent: centered ? 'center' : 'flex-start' }}>
          {label}{sortIcon(key, compact)}
        </span>
      </th>
    );
  };

  const sortLabel = sort
    ? (sort.key.startsWith('w:') ? `W${sort.key.slice(2)}` : (STREAK_SORT_LABEL[sort.key] ?? sort.key))
    : '';

  const canExport = sortedRows.length > 0 && !exporting;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Tombol export dirender ke slot di tab bar (lewat portal) */}
      {exportTarget && createPortal(
        <button
          onClick={handleExport}
          disabled={!canExport}
          title={sortedRows.length === 0 ? 'Belum ada data untuk diexport' : 'Export tabel Non Repeat Order ke Excel'}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            padding: '5px 10px', borderRadius: 6,
            background: 'transparent', border: `1px solid ${t.inputBorder}`,
            color: canExport ? t.tableHeadText : t.textMuted,
            fontSize: 11, fontWeight: 700, fontFamily: 'IBM Plex Mono, monospace',
            cursor: canExport ? 'pointer' : 'not-allowed',
            opacity: canExport ? 1 : 0.5,
            whiteSpace: 'nowrap',
          }}
        >
          <FileDown size={13} />
          {exporting ? 'Mengexport…' : 'Export'}
        </button>,
        exportTarget,
      )}

      <div style={{ border: `1px solid ${t.border}`, borderRadius: 10, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 520 }}>
          <table style={{ borderCollapse: 'collapse', fontFamily: 'IBM Plex Mono,monospace' }}>
            <thead>
              <tr>
                <th style={{ ...thBase, textAlign: 'left', left: 0, zIndex: 30, minWidth: W_NO, width: W_NO }}>#</th>
                {sortableTh('salesman',    'Salesman',    { textAlign: 'left', left: W_NO,                                   zIndex: 30, minWidth: W_SAL,  width: W_SAL })}
                {sortableTh('customer_id', 'Customer ID', { textAlign: 'left', left: W_NO + W_SAL,                           zIndex: 30, minWidth: W_CUST, width: W_CUST })}
                {sortableTh('outlet',      'Outlet',      { textAlign: 'left', left: W_NO + W_SAL + W_CUST,                  zIndex: 30, minWidth: W_OUT,  width: W_OUT })}
                {sortableTh('outlet_type', 'Tipe Outlet', { textAlign: 'left', left: W_NO + W_SAL + W_CUST + W_OUT,          zIndex: 30, minWidth: W_TYPE, width: W_TYPE })}
                {sortableTh('product',     'Produk',      { textAlign: 'left', left: W_NO + W_SAL + W_CUST + W_OUT + W_TYPE, zIndex: 30, minWidth: W_PROD, width: W_PROD })}
                {sortableTh('total', 'Total',             { textAlign: 'center', left: W_NO + W_SAL + W_CUST + W_OUT + W_TYPE + W_PROD, zIndex: 30, minWidth: W_TOTAL, width: W_TOTAL, padding: '8px 6px', borderRight: `2px solid ${t.border}`, }, { firstDir: 'desc' })}
                {weekCols.map(w =>
                  sortableTh(`w:${w}`, `W${w}`, { textAlign: 'center', zIndex: 20, padding: '8px 0', minWidth: 30, width: 30 }, { firstDir: 'desc', compact: true, reactKey: w })
                )}
              </tr>
            </thead>
            <tbody>
              {sortedRows.length === 0 ? (
                <tr><td colSpan={7 + weekCols.length} style={{ padding: '24px', textAlign: 'center', color: t.textMuted, fontSize: 11 }}>Belum ada data</td></tr>
              ) : sortedRows.map((r, i) => (
                <tr key={`${r.salesman}-${r.customer_id}-${r.outlet}-${r.product}`}>
                  <td style={{ ...stickyBase, left: 0, zIndex: 10, padding: '7px 12px', fontSize: 10, color: t.textMuted }}>{i + 1}</td>
                  <td style={{ ...stickyBase, left: W_NO, zIndex: 10, padding: '7px 12px', fontSize: 11, fontWeight: 600, color: t.text, whiteSpace: 'nowrap', minWidth: W_SAL, width: W_SAL }}>{r.salesman || '—'}</td>
                  <td style={{ ...stickyBase, left: W_NO + W_SAL, zIndex: 10, padding: '7px 12px', fontSize: 10, color: t.textSub, whiteSpace: 'nowrap' }}>{r.customer_id || '—'}</td>
                  <td style={{ ...stickyBase, left: W_NO + W_SAL + W_CUST, zIndex: 10, padding: '7px 12px', fontSize: 11, fontWeight: 600, color: t.text, whiteSpace: 'nowrap' }}>{r.outlet}</td>
                  <td style={{ ...stickyBase, left: W_NO + W_SAL + W_CUST + W_OUT, zIndex: 10, padding: '7px 12px', fontSize: 11, fontWeight: 600, color: t.text, whiteSpace: 'nowrap', minWidth: W_TYPE, width: W_TYPE }}>{r.outlet_type}</td>
                  <td style={{ ...stickyBase, left: W_NO + W_SAL + W_CUST + W_OUT + W_TYPE, zIndex: 10, padding: '7px 12px', fontSize: 10, color: t.text, whiteSpace: 'nowrap', minWidth: W_PROD, width: W_PROD }}>{r.product || '—'}</td>
                  <td style={{ ...stickyBase, left: W_NO + W_SAL + W_CUST + W_OUT + W_TYPE + W_PROD, zIndex: 10, padding: '7px 6px', textAlign: 'center', fontSize: 11, fontWeight: 700, color: t.text, minWidth: W_TOTAL, width: W_TOTAL, borderRight: `2px solid ${t.border}`,
                  }}>
                    {countInRange(r.weeks)}
                  </td>
                  {weekCols.map(w => {
                    const st = cellState(r, w);
                    const c = CELL[st];
                    return (
                      <td key={w}
                        title={c.tip ? `${r.outlet} (W${w}): ${c.tip}` : undefined}
                        style={{
                          padding: 0, textAlign: 'center', width: 30, minWidth: 40, height: 28,
                          background: c.bg || (i % 2 === 1 ? t.rowAlt : 'transparent'),
                          borderLeft: `1px solid ${t.border}`,
                          color: c.color,
                          fontSize: 10, fontWeight: 700,
                        }}>
                        {c.txt}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ padding: '8px 12px', borderTop: `1px solid ${t.border}`, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 10, color: t.textMuted, fontFamily: 'IBM Plex Mono,monospace', minHeight: 20 }}>
          <span>{sortedRows.length.toLocaleString('id-ID')} baris</span>
          {sort ? (
            <>
              <span>
                Diurutkan: <b style={{ color: t.text }}>{sortLabel}</b> {sort.dir === 'asc' ? '↑' : '↓'}
              </span>
              <button
                onClick={() => setSort(null)}
                style={{ background: 'none', border: `1px solid ${t.inputBorder}`, borderRadius: 4, color: t.textSub, fontSize: 10, fontFamily: 'IBM Plex Mono,monospace', cursor: 'pointer', padding: '1px 8px' }}
              >
                Reset urutan
              </button>
            </>
          ) : (
            <span>Klik header kolom untuk mengurutkan</span>
          )}
          <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 12, flexWrap: 'wrap' }}>
            <span><b style={{ color: t.negText }}>X</b> Plan tanpa EC</span>
            <span><b style={{ color: '#10b981' }}>✓</b> Ada EC</span>
            <span><b style={{ color: '#f59e0b' }}>*</b> Plan tanpa EC</span>
            <span><b style={{ color: t.textFaint }}>–</b> Tidak ada Plan</span>
          </span>
        </div>
      </div>
    </div>
  );
}