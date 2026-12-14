import { useEffect, useState } from 'react';

/**
 * Tracks the rendered height of the element attached via the returned ref callback (0 until measured).
 */
export function useElementHeight<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [element, setElement] = useState<T | null>(null);
  const [height, setHeight] = useState(0);

  useEffect(() => {
    if (!element) return;
    setHeight(Math.round(element.getBoundingClientRect().height));
    const observer = new ResizeObserver(() => {
      setHeight(Math.round(element.getBoundingClientRect().height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [setElement, height];
}
