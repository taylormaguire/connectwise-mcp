import { describe, expect, it } from 'vitest';
import {
  cwDate,
  cwDateRange,
  cwEquals,
  cwIn,
  cwLike,
  cwString,
  joinConditions,
} from '../src/api/conditions.js';

describe('ConnectWise conditions builder', () => {
  it('formats strings safely and strips control chars', () => {
    expect(cwString('Acme Corp')).toBe('"Acme Corp"');
    expect(cwString('Acme "Prime"')).toBe(`'Acme "Prime"'`);
    expect(cwString('Line1\nLine2')).toBe('"Line1 Line2"');
  });

  it('builds like, equals, and in expressions', () => {
    expect(cwLike('summary', 'VPN')).toBe('summary like "%VPN%"');
    expect(cwLike('summary', 'VPN%')).toBe('summary like "VPN%"');
    expect(cwEquals('closedFlag', false)).toBe('closedFlag=false');
    expect(cwEquals('board/id', 12)).toBe('board/id=12');
    expect(cwEquals('member/identifier', 'jsmith')).toBe('member/identifier="jsmith"');
    expect(cwIn('status/name', ['New', 'In Progress'])).toBe('status/name in ("New", "In Progress")');
  });

  it('formats bare dates and ISO timestamps into ConnectWise brackets', () => {
    expect(cwDate('2026-12-01', false)).toBe('[2026-12-01T00:00:00Z]');
    expect(cwDate('2026-12-01', true)).toBe('[2026-12-01T23:59:59Z]');
    expect(cwDate('2026-12-01T14:30:00.000Z')).toBe('[2026-12-01T14:30:00Z]');
    expect(cwDate('[2026-12-01T00:00:00Z]')).toBe('[2026-12-01T00:00:00Z]');
    expect(() => cwDate('not-a-date')).toThrow(/Invalid date/i);
  });

  it('builds date ranges and wraps extraConditions in parentheses', () => {
    const range = cwDateRange('timeStart', '2026-12-01', '2026-12-07');
    expect(range).toEqual([
      'timeStart >= [2026-12-01T00:00:00Z]',
      'timeStart <= [2026-12-07T23:59:59Z]',
    ]);

    const joined = joinConditions(
      [cwEquals('closedFlag', false), ...range],
      'priority/id=1 or priority/id=2'
    );
    expect(joined).toBe(
      'closedFlag=false and timeStart >= [2026-12-01T00:00:00Z] and timeStart <= [2026-12-07T23:59:59Z] and (priority/id=1 or priority/id=2)'
    );
  });
});
