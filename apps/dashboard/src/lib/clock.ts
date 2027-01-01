import { useEffect, useState } from "react";

export function useClock(intervalMs: number | null = 1000): number {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (intervalMs === null) {
      return;
    }

    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        setNow(Date.now());
      }
    }, intervalMs);

    return () => clearInterval(timer);
  }, [intervalMs]);

  return now;
}
