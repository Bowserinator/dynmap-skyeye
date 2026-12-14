import { useEffect, useRef, useState } from 'react';
import type { TimelineBucketItem } from '../types';
import {
  pickBucketMs,
  TimelineSummaryLoader,
  type TimelineDataBounds,
} from './timelineSummary';

/**
 * React binding for loading timeline summaries that follow the visible range and zoom level.
 */

interface UseTimelineSummaryParams {
  fromMs: number;
  toMs: number;
  widthPx: number;
  refreshKey: number;
}

const FALLBACK_WIDTH_PX = 1200;

export function useTimelineSummary({ fromMs, toMs, widthPx, refreshKey }: UseTimelineSummaryParams): {
  buckets: TimelineBucketItem[];
  dataBounds: TimelineDataBounds | null;
} {
  const loaderRef = useRef<TimelineSummaryLoader | null>(null);
  if (loaderRef.current === null) loaderRef.current = new TimelineSummaryLoader();

  const [state, setState] = useState<{
    buckets: TimelineBucketItem[];
    dataBounds: TimelineDataBounds | null;
  }>({ buckets: [], dataBounds: null });

  useEffect(() => {
    let active = true;
    const bucketMs = pickBucketMs(Math.max(1, toMs - fromMs), widthPx || FALLBACK_WIDTH_PX);
    loaderRef.current
      ?.load(fromMs, toMs, bucketMs)
      .then((summary) => {
        if (!active) return;
        setState({ buckets: summary.items, dataBounds: summary.dataBounds });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [fromMs, toMs, widthPx, refreshKey]);

  return state;
}
