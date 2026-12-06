import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HOME_ROW_KEYS,
  HOME_ROW_DEFS,
  LEGACY_DEFAULT_HOME_ROW_KEYS,
  enabledHomeRows,
  homeRowDef,
  isHomeRowKey,
  normalizeHomeRows,
  upgradeHomeRows,
} from './home-rows';
import type { HomeRowKey } from './types';

describe('home rows', () => {
  it('定义里的 key 唯一，默认开启的行都在定义里', () => {
    const keys = HOME_ROW_DEFS.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of DEFAULT_HOME_ROW_KEYS) expect(keys).toContain(key);
    expect(homeRowDef('latest')?.hours).toBe(72);
    expect(homeRowDef('documentary')?.leaves).toEqual(['纪录片']);
    expect(DEFAULT_HOME_ROW_KEYS).toHaveLength(8);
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
    expect(enabledRest).toEqual(['action', 'comedy', 'scifi', 'tv-cn', 'tv-us', 'anime-jp', 'documentary']);
  });

  it('enabled 字段缺省为 true', () => {
    expect(normalizeHomeRows([{ key: 'comedy' }])[0]).toEqual({ key: 'comedy', enabled: true });
  });

  it('upgradeHomeRows：还是老默认（5 行）的用户升级到新默认 8 行', () => {
    // 老版本把 15 行全存下来，只有老的 5 行开着
    const legacy = HOME_ROW_DEFS
      .filter((d) => d.key !== 'documentary')
      .map((d) => ({ key: d.key, enabled: LEGACY_DEFAULT_HOME_ROW_KEYS.includes(d.key) }));
    expect(enabledHomeRows(legacy).map((r) => r.key)).toEqual(LEGACY_DEFAULT_HOME_ROW_KEYS);
    const upgraded = upgradeHomeRows(legacy);
    expect(enabledHomeRows(upgraded).map((r) => r.key)).toEqual(DEFAULT_HOME_ROW_KEYS);
    expect(upgraded.map((r) => r.key)).toEqual(HOME_ROW_DEFS.map((d) => d.key));
  });

  it('upgradeHomeRows：用户自己调过的（开关组合与老默认不同）保持原样', () => {
    const custom = normalizeHomeRows([{ key: 'horror' }, { key: 'action', enabled: false }]);
    expect(upgradeHomeRows(custom)).toEqual(custom);
    // 动作片仍关着（用户关的），恐怖片仍开着（用户开的）
    const enabled = enabledHomeRows(upgradeHomeRows(custom)).map((r) => r.key);
    expect(enabled).toContain('horror');
    expect(enabled).not.toContain('action');
  });
});
