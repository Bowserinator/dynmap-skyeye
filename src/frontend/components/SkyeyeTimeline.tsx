import { useEffect, useRef } from 'react';
import { DataSet } from 'vis-data';
import { Timeline, type DataItem } from 'vis-timeline';
import { clamp } from '../../utils/math';
import { MIN_TIMELINE_SPAN_MS, MINUTE_MS, SECOND_MS } from '../../utils/time';
import type { TimelineBucketItem } from '../types';

/**
 * Interactive timeline displaying sample activity lanes, failures, and a scrubbable cursor.
 */

interface SkyeyeTimelineProps {
  rangeFromMs: number;
  rangeToMs: number;
  minTimeMs: number;
  maxTimeMs: number;
  selectedTimeMs: number;
  isStale: boolean;
  buckets: TimelineBucketItem[];
  onRangeChange: (fromMs: number, toMs: number) => void;
  onSelectTime: (tsMs: number) => void;
  onJumpToLive: () => void;
}

const GROUPS = [
  { id: 'tiles', content: 'TILES' },
  { id: 'players', content: 'PLAYERS' },
  { id: 'markers', content: 'MARKERS' },
  { id: 'world', content: 'WORLD' },
  { id: 'failures', content: 'FAILURES' },
] as const;

const RANGE_CHANGE_DEBOUNCE_MS = 180;
const CLICK_AFTER_DRAG_GUARD_MS = 250;
const WINDOW_SYNC_TOLERANCE_MS = 500;

function mapKindToGroup(kind: string): 'tiles' | 'players' | 'markers' | 'world' {
  if (kind === 'tile_head' || kind === 'tile_get') return 'tiles';
  if (kind === 'players' || kind === 'face') return 'players';
  if (kind === 'markers' || kind === 'icon') return 'markers';
  return 'world';
}

export function SkyeyeTimeline({
  rangeFromMs,
  rangeToMs,
  minTimeMs,
  maxTimeMs,
  selectedTimeMs,
  isStale,
  buckets,
  onRangeChange,
  onSelectTime,
  onJumpToLive,
}: SkyeyeTimelineProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<Timeline | null>(null);
  const itemsRef = useRef<DataSet<DataItem> | null>(null);
  const minTimeRef = useRef(minTimeMs);
  minTimeRef.current = minTimeMs;
  const maxTimeRef = useRef(maxTimeMs);
  maxTimeRef.current = maxTimeMs;
  const callbacksRef = useRef({ onRangeChange, onSelectTime, onJumpToLive });
  callbacksRef.current = { onRangeChange, onSelectTime, onJumpToLive };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const groups = new DataSet(
      GROUPS.map((g, idx) => ({
        id: g.id,
        content: g.content,
        order: idx,
      }))
    );
    const items = new DataSet<DataItem>([]);
    itemsRef.current = items;

    const timeline = new Timeline(el, items, groups, {
      start: new Date(rangeFromMs),
      end: new Date(rangeToMs),
      min: new Date(minTimeMs),
      max: new Date(maxTimeMs),
      stack: false,
      snap: null,
      showCurrentTime: false,
      zoomMin: MIN_TIMELINE_SPAN_MS,
      zoomMax: Math.max(MINUTE_MS, maxTimeMs - minTimeMs),
      margin: { item: { horizontal: 0, vertical: 0 }, axis: 0 },
      selectable: false,
      orientation: { axis: 'top' },
    });

    timeline.addCustomTime(new Date(selectedTimeMs), 'cursor');
    timelineRef.current = timeline;

    let rangeTimer: ReturnType<typeof setTimeout> | null = null;
    timeline.on('rangechanged', (props: { start: Date; end: Date; byUser?: boolean }) => {
      if (!props.byUser) return;
      if (rangeTimer) clearTimeout(rangeTimer);
      rangeTimer = setTimeout(() => {
        const minBound = minTimeRef.current;
        const now = Math.max(maxTimeRef.current, Date.now());
        const end = clamp(props.end.getTime(), minBound + MIN_TIMELINE_SPAN_MS, now);
        const start = clamp(props.start.getTime(), minBound, end - MIN_TIMELINE_SPAN_MS);
        callbacksRef.current.onRangeChange(start, end);
      }, RANGE_CHANGE_DEBOUNCE_MS);
    });

    let lastDragAt = 0;
    const selectCursorTime = (ms: number, fromDrag: boolean) => {
      if (fromDrag) lastDragAt = Date.now();
      const now = Math.max(maxTimeRef.current, Date.now());
      if (ms >= maxTimeRef.current) {
        timeline.setCustomTime(new Date(now), 'cursor');
        callbacksRef.current.onJumpToLive();
        return;
      }
      const clamped = Math.max(minTimeRef.current, ms);
      if (!fromDrag || clamped !== ms) {
        timeline.setCustomTime(new Date(clamped), 'cursor');
      }
      callbacksRef.current.onSelectTime(clamped);
    };

    timeline.on('timechange', (props: { id: string; time: Date }) => {
      if (props.id === 'cursor') selectCursorTime(props.time.getTime(), true);
    });

    timeline.on('timechanged', (props: { id: string; time: Date }) => {
      if (props.id === 'cursor') selectCursorTime(props.time.getTime(), true);
    });

    timeline.on('click', (props: { time?: Date; what?: string; event?: Event }) => {
      if (Date.now() - lastDragAt < CLICK_AFTER_DRAG_GUARD_MS) return;
      if (props.what !== 'background' && props.what !== 'item') return;
      const target = props.event?.target;
      if (target instanceof Element && target.closest('.vis-time-axis, .vis-top, .vis-labelset')) {
        return;
      }
      if (props.time) {
        selectCursorTime(props.time.getTime(), false);
      }
    });

    return () => {
      if (rangeTimer) clearTimeout(rangeTimer);
      timeline.destroy();
      timelineRef.current = null;
      itemsRef.current = null;
    };
  }, []);

  useEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    timeline.setOptions({
      min: new Date(minTimeMs),
      max: new Date(maxTimeMs),
      zoomMax: Math.max(MINUTE_MS, maxTimeMs - minTimeMs),
    });
  }, [minTimeMs, maxTimeMs]);

  useEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    const win = timeline.getWindow();
    if (
      Math.abs(win.start.getTime() - rangeFromMs) > WINDOW_SYNC_TOLERANCE_MS ||
      Math.abs(win.end.getTime() - rangeToMs) > WINDOW_SYNC_TOLERANCE_MS
    ) {
      timeline.setWindow(new Date(rangeFromMs), new Date(rangeToMs), { animation: false });
    }
  }, [rangeFromMs, rangeToMs]);

  useEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    try {
      timeline.setCustomTime(new Date(selectedTimeMs), 'cursor');
      const customEls = containerRef.current?.querySelectorAll('.vis-custom-time');
      customEls?.forEach((node) => {
        node.classList.toggle('skyeye-cursor-stale', isStale);
        node.classList.toggle('skyeye-cursor-ok', !isStale);
      });
    } catch {
      // cursor not mounted yet
    }
  }, [selectedTimeMs, isStale]);

  useEffect(() => {
    const items = itemsRef.current;
    if (!items) return;

    const merged = new Map<
      string,
      { group: string; startMs: number; endMs: number; count: number; failed: number }
    >();

    for (const b of buckets) {
      const okTotal = b.ok + b.unchanged;
      if (okTotal > 0) {
        const group = mapKindToGroup(b.kind);
        const key = `${group}:${b.bucket}`;
        const prev = merged.get(key);
        if (prev) {
          prev.count += okTotal;
        } else {
          merged.set(key, {
            group,
            startMs: b.startMs,
            endMs: Math.max(b.startMs + SECOND_MS, b.endMs),
            count: okTotal,
            failed: 0,
          });
        }
      }
      if (b.failed > 0) {
        const key = `failures:${b.bucket}`;
        const prev = merged.get(key);
        if (prev) {
          prev.failed += b.failed;
        } else {
          merged.set(key, {
            group: 'failures',
            startMs: b.startMs,
            endMs: Math.max(b.startMs + SECOND_MS, b.endMs),
            count: 0,
            failed: b.failed,
          });
        }
      }
    }

    const byGroup = new Map<string, Array<{ startMs: number; endMs: number; total: number }>>();
    for (const entry of merged.values()) {
      const total = entry.group === 'failures' ? entry.failed : entry.count;
      const list = byGroup.get(entry.group) ?? [];
      list.push({ startMs: entry.startMs, endMs: entry.endMs, total });
      byGroup.set(entry.group, list);
    }

    const nextItems: DataItem[] = [];
    for (const [group, list] of byGroup.entries()) {
      list.sort((a, b) => a.startMs - b.startMs);
      const runs: typeof list = [];
      for (const entry of list) {
        const last = runs[runs.length - 1];
        if (last && entry.startMs <= last.endMs) {
          last.endMs = Math.max(last.endMs, entry.endMs);
          last.total += entry.total;
        } else {
          runs.push({ ...entry });
        }
      }
      for (const run of runs) {
        nextItems.push({
          id: `${group}:${run.startMs}`,
          group,
          start: new Date(run.startMs),
          end: new Date(run.endMs),
          content: '',
          title: `${group}: ${run.total} samples`,
          type: 'range',
          className: `skyeye-tl-${group}`,
        });
      }
    }

    items.clear();
    if (nextItems.length > 0) {
      items.add(nextItems);
    }
  }, [buckets]);

  return (
    <div
      ref={containerRef}
      data-testid="skyeye-vis-timeline"
      className="skyeye-timeline-shell w-full"
    />
  );
}
