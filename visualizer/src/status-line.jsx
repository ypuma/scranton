// A line that says what just happened or what a thing is doing: announced politely, in the error tone when it failed.
import { Text } from '@astryxdesign/core/Text';

const TONES = {
  error: { color: 'var(--color-text-error)' },
  busy: { color: 'var(--color-text-secondary)' },
};

export function StatusLine({ id, text, tone = '', live = true }) {
  return (
    <Text id={id} type="supporting" display="block" role={live ? 'status' : undefined} aria-live={live ? 'polite' : undefined}
      data-tone={tone || undefined} style={TONES[tone]}>
      {text}
    </Text>
  );
}
