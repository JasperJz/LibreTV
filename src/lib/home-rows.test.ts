import { describe, expect, it } from 'vitest';
import { DEFAULT_HOME_ROW_KEYS, HOME_ROW_DEFS, enabledHomeRows, homeRowDef, isHomeRowKey, normalizeHomeRows } from './home-rows';
import type { HomeRowKey } from './types';

describe('home rows', () => {
  it('定义里的 key 唯一，默认开启的行都在定义里', () => {
    const keys = HOME_ROW_DEFS.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of DEFAULT_HOME_ROW_KEYS) expect(keys).toContain(key);
    expect(homeRowDef('latest')?.hours).toBe(24);
    expect(homeRowDef('thriller')?.leaves).toEqual(['惊悚片', '悬疑片']);
  });

  it('isHomeRowKey', () => {
    expect(isHomeRowKey('action')).toBe(true);
    expect(isHomeRowKey('nope')).toBe(false);
    expect(isHomeRowKey(null)).toBe(false);
  });

  it('null / 非数组 → 每个定义恰好一次，默认行开启其余关闭', () => {
    const rows = normalizeHomeRows(null);
    expect(rows.map((r) => r.key)).toEqual(HOME_ROW_DEFS.map((d) => d.key));
    expect(enabledHomeRows(rows).map((r) => r.key)).toEqual(DEFAULT_HOME_ROW_KEYS);
    expect(normalizeHomeRows('x')).toEqual(rows);
  });

  it('保留用户顺序，去重、丢未知键，缺的补在末尾', () => {
    const rows = normalizeHomeRows([
      { key: 'variety', enabled: false },
      { key: 'bogus', enabled: true },
      { key: 'horror' },
      { key: 'variety', enabled: true },
      'junk',
      { key: 'latest', enabled: false },
    ]);
    expect(rows.slice(0, 3)).toEqual([
      { key: 'variety', enabled: false },
      { key: 'horror', enabled: true },
      { key: 'latest', enabled: false },
    ]);
    expect(rows).toHaveLength(HOME_ROW_DEFS.length);
    const rest = rows.slice(3).map((r) => r.key);
    expect(rest).not.toContain('variety');
    expect(rest).not.toContain('horror');
    // 其余默认行仍然开启
    const enabledRest = enabledHomeRows(rows.slice(3)).map((r) => r.key as HomeRowKey);
    expect(enabledRest).toEqual(['action', 'tv-cn', 'anime-jp']);
  });

  it('enabled 字段缺省为 true', () => {
    expect(normalizeHomeRows([{ key: 'comedy' }])[0]).toEqual({ key: 'comedy', enabled: true });
  });
});
