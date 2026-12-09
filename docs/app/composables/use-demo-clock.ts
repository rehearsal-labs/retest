import type { MaybeRefOrGetter, Ref } from 'vue';

import { useDocumentVisibility, useIntersectionObserver, useMounted, usePreferredReducedMotion } from '@vueuse/core';

/**
 * The clock a demonstration plays by. Every demo on the site is a pure function
 * of `time`: rows appear when the clock passes their moment, a stage settles
 * when it passes another, so the same markup draws the demo mid-way, at the
 * end, or scrubbed back to the start.
 *
 * The clock starts on its own once the frame is in view and stops when it
 * leaves, so a page with several demos never plays the ones nobody is
 * looking at, and it picks up again when the frame comes back. A pause the
 * reader chose is theirs: it holds until they press play. A person who prefers
 * reduced motion is shown the end at once and nothing moves unless they press
 * play themselves.
 */
export type DemoClock = {
  /** How long the demo runs, in milliseconds. */
  duration: number;
  /** Milliseconds into the demo, from 0 to `duration`. */
  time: Ref<number>;
  playing: Ref<boolean>;
  ended: Ref<boolean>;
  /** 0 to 1. */
  progress: Ref<number>;
  play: () => void;
  pause: () => void;
  replay: () => void;
  seek: (ms: number) => void;
};

export type DemoClockOptions = {
  /** How long the demo runs, in milliseconds. */
  duration: number;
  /** The element whose visibility starts and stops the clock. */
  target: MaybeRefOrGetter<HTMLElement | null | undefined>;
  /** Start on its own when the target comes into view. Default true. */
  autoplay?: boolean;
  /** How much of the target must be visible before it starts. Default 0.4. */
  threshold?: number;
};

export function useDemoClock(options: DemoClockOptions): DemoClock {
  const autoplay = options.autoplay ?? true;
  const threshold = options.threshold ?? 0.4;
  const time = ref(0);
  const playing = ref(false);
  const ended = computed(() => time.value >= options.duration);
  const progress = computed(() => Math.min(1, time.value / options.duration));

  const reducedMotion = usePreferredReducedMotion();
  const visibility = useDocumentVisibility();
  const inView = ref(false);
  // Autoplay is spent once per visit: scrolling back to a finished demo shows
  // it finished, and only Replay starts it again.
  let started = false;
  // The page stopped the clock, by scrolling the demo away or hiding the tab,
  // while it was playing. Only this kind of stop starts again on its own; a
  // pause the reader pressed clears it.
  let suspended = false;

  let frame = 0;
  let last = 0;

  function tick(now: number) {
    if (!playing.value) return;
    const elapsed = now - last;
    last = now;
    time.value = Math.min(options.duration, time.value + elapsed);
    if (time.value >= options.duration) {
      playing.value = false;
      return;
    }
    frame = requestAnimationFrame(tick);
  }

  function play() {
    suspended = false;
    if (playing.value) return;
    if (time.value >= options.duration) time.value = 0;
    playing.value = true;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  function halt() {
    playing.value = false;
    cancelAnimationFrame(frame);
  }

  function pause() {
    suspended = false;
    halt();
  }

  function seek(ms: number) {
    time.value = Math.max(0, Math.min(options.duration, ms));
  }

  function replay() {
    pause();
    time.value = 0;
    play();
  }

  useIntersectionObserver(options.target, (entries) => {
    const entry = entries[entries.length - 1];
    // Dropping under the threshold still reports an intersection while any of
    // the target shows, so the ratio decides.
    inView.value = entry !== undefined && entry.isIntersecting && entry.intersectionRatio >= threshold;
  }, { threshold });

  // The preference is read only once the demo is mounted: the prerendered page
  // drew the start, so the first client render must draw it too. It can land
  // on a demo that has already started. Either way the end is shown and
  // autoplay is spent.
  const mounted = useMounted();
  watch([reducedMotion, mounted], ([motion, isMounted]) => {
    if (!isMounted || motion !== 'reduce') return;
    started = true;
    pause();
    time.value = options.duration;
  }, { immediate: true });

  watch([inView, visibility], ([visible, documentState]) => {
    if (!visible || documentState === 'hidden') {
      if (!playing.value) return;
      halt();
      suspended = true;
      return;
    }
    if (suspended) {
      play();
      return;
    }
    if (autoplay && !started) {
      started = true;
      play();
    }
  }, { immediate: true });

  onBeforeUnmount(halt);

  return { duration: options.duration, time, playing, ended, progress, play, pause, replay, seek };
}

/** True once the clock has passed a moment. The building block of every demo's state. */
export function reached(time: Ref<number>, at: number): boolean {
  return time.value >= at;
}
