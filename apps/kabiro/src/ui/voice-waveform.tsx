import type { VoiceAudioLevels } from "./voice-capabilities";

export function VoiceWaveform(props: { levels: VoiceAudioLevels }) {
  return (
    <span
      class="voice-bars inline-flex h-3.5 items-center gap-0.5 [&>span]:block [&>span]:w-0.5 [&>span]:h-[calc(4px+10px*var(--bar-level,0.3))] [&>span]:rounded-full [&>span]:bg-current [&>span]:transition-[height] [&>span]:duration-75 [&>span]:ease-linear motion-reduce:[&>span]:transition-none"
      aria-hidden="true"
    >
      <span style={{ "--bar-level": String(props.levels[0]) }} />
      <span style={{ "--bar-level": String(props.levels[1]) }} />
      <span style={{ "--bar-level": String(props.levels[2]) }} />
      <span style={{ "--bar-level": String(props.levels[3]) }} />
    </span>
  );
}
