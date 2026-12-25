// Uses the theme's colors when there is a theme, and plain ones when there is not.
export const s = {
  stack: { display: 'flex', flexDirection: 'column' as const, gap: '1rem', width: '100%' },
  row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', color: 'var(--auth-fg, #111827)', fontSize: '0.875rem', overflowWrap: 'anywhere' as const },
  list: { listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column' as const, gap: '0.75rem' },
  text: { fontSize: '0.875rem', lineHeight: 1.5, margin: 0, color: 'var(--auth-muted, #4b5563)' },
  heading: { fontSize: '1rem', fontWeight: 600, margin: 0, color: 'var(--auth-fg, #111827)' },
  label: { fontSize: '0.875rem', fontWeight: 500, color: 'var(--auth-fg, #111827)', display: 'flex', flexDirection: 'column' as const, gap: '0.375rem' },
  input: { borderRadius: 'var(--auth-radius, 6px)', border: '1px solid var(--auth-border, #d1d5db)', background: 'var(--auth-input-bg, #fff)', color: 'var(--auth-fg, #111827)', padding: '0.5rem 0.75rem', fontSize: '1rem', width: '100%', boxSizing: 'border-box' as const },
  button: { borderRadius: 'var(--auth-radius, 6px)', background: 'var(--auth-btn-bg, #111827)', color: 'var(--auth-btn-fg, #fff)', border: 'none', padding: '0.625rem 1rem', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer', width: '100%' },
  quiet: { width: 'auto', borderRadius: 'var(--auth-radius, 6px)', background: 'transparent', color: 'var(--auth-fg, #111827)', border: '1px solid var(--auth-border, #d1d5db)', padding: '0.375rem 0.75rem', fontSize: '0.8125rem', cursor: 'pointer', flexShrink: 0 },
  error: { fontSize: '0.875rem', margin: 0, color: 'var(--auth-error-fg, #b91c1c)' },
  code: { fontFamily: 'monospace', fontSize: '0.9375rem', color: 'var(--auth-fg, #111827)', overflowWrap: 'anywhere' as const },
}
