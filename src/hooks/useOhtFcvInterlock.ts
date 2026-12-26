import { useEffect, useState, useMemo } from 'react';

/**
 * Historical telemetry sample used to track physical water accumulation in OHT tanks.
 */
interface TelemetrySample {
  time: number;
  level: number;
  tot: number;
}

// Module-level history cache indexed by tank key (e.g. 'oht-1', 'oht-2', 'oht-3', 'oht-4').
// Preserves state across component re-mounts (e.g. toggling between Cards and Process view)
// and prevents artificial wait-times or glitches.
const tankHistoryMap = new Map<string, TelemetrySample[]>();

interface FcvLatchState {
  isOpen: boolean;
  lastActiveAt: number;
  lastFlowVal: number;
}

const fcvLatchMap = new Map<string, FcvLatchState>();

// Hysteresis thresholds to prevent ON/OFF chatter when RTU values hover near
// the cut-in point (e.g. OHT-1 running at 1.48–1.52 Bar).
const FLOW_ON_THRESHOLD = 0.2;
const FLOW_HOLD_THRESHOLD = 0.1;
const PT_ON_THRESHOLD = 1.2;
const PT_HOLD_THRESHOLD = 0.8;

// Hold FCV & pipe animation OPEN across brief single-packet dips between RTU
// publish intervals (~17–20s). Only close after sustained zero/no-pressure.
const FCV_OFF_HOLD_MS = 60_000;

export interface UseOhtFcvInterlockProps {
  tankKey: string;     // Unique tank identifier (e.g. 'oht-1', 'oht-2', 'oht-3', 'oht-4')
  flowVal: number;     // Inlet flow meter reading in m³/h
  ptVal: number;       // Inlet pressure transmitter reading in Bar
  ltVal: number;       // Tank level percentage (0 - 100%)
  totVal: number;      // Totalizer cumulative volume in m³
}

export interface OhtFcvInterlockResult {
  hasFlow: boolean;              // Flow meter is actively reading (> 0.2 m³/h)
  isPressurized: boolean;        // Pressure transmitter meets threshold (>= 1.2 Bar, holds >= 0.8 Bar)
  isLevelRising: boolean;        // Tank level is trending upwards (+0.02% or higher over window)
  isTotIncreasing: boolean;      // Cumulative totalizer is advancing (+0.01 m³ or higher over window)
  isWaterAccumulating: boolean;  // Either Level is rising OR Totalizer is advancing
  isConfirmedInflow: boolean;    // Confirmed active inflow (with hysteresis + hold)
  fcvOpen: boolean;              // Final valve operational state (OPEN / CLOSED)
  heldFlowVal: number;           // Smooth flow value held for animation during brief dips
}

/**
 * Industrial SCADA Verification Hook for Automated Flow Control Valves (FCV).
 *
 * Uses hysteresis (Schmitt trigger) + off-delay hold so the valve and pipe
 * animation stay smoothly ON across RTU publish intervals and minor value
 * fluctuations instead of flapping ON -> OFF -> ON.
 *
 * - Opens when: Flow > 0.2 m³/h AND PT >= 1.2 Bar
 * - Holds while: Flow > 0.1 m³/h AND PT >= 0.8 Bar (plus 60s off-delay hold)
 * - Still rejects trapped static pressure (e.g. 10.1 Bar with zero flow).
 */
export const useOhtFcvInterlock = ({
  tankKey,
  flowVal,
  ptVal,
  ltVal,
  totVal,
}: UseOhtFcvInterlockProps): OhtFcvInterlockResult => {
  const [isLevelRising, setIsLevelRising] = useState(false);
  const [isTotIncreasing, setIsTotIncreasing] = useState(false);
  const [tick, setTick] = useState(0);

  const now = Date.now();
  const prevLatch = fcvLatchMap.get(tankKey) || { isOpen: false, lastActiveAt: 0, lastFlowVal: 0 };

  // 1. Flow Interlock (with hysteresis)
  const hasFlow = prevLatch.isOpen ? flowVal > FLOW_HOLD_THRESHOLD : flowVal > FLOW_ON_THRESHOLD;

  // 2. Pressure Interlock (with hysteresis — prevents 1.48 <-> 1.51 Bar flicker)
  const isPressurized = prevLatch.isOpen ? ptVal >= PT_HOLD_THRESHOLD : ptVal >= PT_ON_THRESHOLD;

  const activeNow = hasFlow && isPressurized;

  let nextOpen = false;
  let heldFlowVal = flowVal;

  if (activeNow) {
    nextOpen = true;
    heldFlowVal = flowVal;
    fcvLatchMap.set(tankKey, {
      isOpen: true,
      lastActiveAt: now,
      lastFlowVal: flowVal,
    });
  } else if (prevLatch.isOpen && (now - prevLatch.lastActiveAt) < FCV_OFF_HOLD_MS) {
    // Hold OPEN & keep animation speed smooth until next RTU packets confirm real stop
    nextOpen = true;
    heldFlowVal = prevLatch.lastFlowVal > 0 ? prevLatch.lastFlowVal : flowVal;
  } else {
    nextOpen = false;
    heldFlowVal = flowVal;
    fcvLatchMap.set(tankKey, {
      isOpen: false,
      lastActiveAt: prevLatch.lastActiveAt,
      lastFlowVal: 0,
    });
  }

  // Schedule re-evaluation exactly when the hold grace window expires
  useEffect(() => {
    if (!activeNow && nextOpen) {
      const remaining = Math.max(250, FCV_OFF_HOLD_MS - (Date.now() - prevLatch.lastActiveAt) + 50);
      const timer = setTimeout(() => setTick((t) => (t + 1) % 1_000_000), remaining);
      return () => clearTimeout(timer);
    }
  }, [activeNow, nextOpen, prevLatch.lastActiveAt, tick]);

  useEffect(() => {
    // Guard against uninitialized initial state (0 before first telemetry arrives)
    if (ltVal <= 0 && totVal <= 0) return;

    const sampleNow = Date.now();
    const sessionKey = `mohgaon_fcv_base_${tankKey}`;

    // Load or initialize history
    let history = tankHistoryMap.get(tankKey);
    if (!history) {
      // Try restoring from sessionStorage for instant responsiveness after page reloads
      try {
        const cached = sessionStorage.getItem(sessionKey);
        if (cached) {
          const parsed = JSON.parse(cached) as TelemetrySample[];
          if (Array.isArray(parsed) && parsed.length > 0 && (sampleNow - parsed[parsed.length - 1].time) < 300000) {
            history = parsed;
          }
        }
      } catch {
        // Ignore storage parsing errors
      }
      history = history || [];
    }

    // Append new sample if separated by at least 3 seconds or values changed
    const lastSample = history[history.length - 1];
    if (!lastSample || (sampleNow - lastSample.time >= 3000 && (lastSample.level !== ltVal || lastSample.tot !== totVal))) {
      history.push({ time: sampleNow, level: ltVal, tot: totVal });
    }

    // Maintain a 3-minute sliding window (180,000 ms), max 30 samples
    const windowMs = 3 * 60 * 1000;
    const pruned = history.filter(s => sampleNow - s.time <= windowMs).slice(-30);
    tankHistoryMap.set(tankKey, pruned);

    try {
      sessionStorage.setItem(sessionKey, JSON.stringify(pruned));
    } catch {
      // Ignore storage write errors
    }

    if (pruned.length >= 2) {
      const oldest = pruned[0];
      const deltaLevel = ltVal - oldest.level;
      const deltaTot = totVal - oldest.tot;

      // Tank level rise: current level is at least 0.02% higher than oldest sample in window
      setIsLevelRising(deltaLevel >= 0.02);

      // Totalizer rise: cumulative totalizer is at least 0.01 m³ higher than oldest sample
      setIsTotIncreasing(deltaTot >= 0.01);
    }
  }, [tankKey, ltVal, totVal]);

  // 3. Water Accumulation Check (tracked for diagnostics)
  const isWaterAccumulating = isLevelRising || isTotIncreasing;

  return {
    hasFlow,
    isPressurized,
    isLevelRising,
    isTotIncreasing,
    isWaterAccumulating,
    isConfirmedInflow: nextOpen,
    fcvOpen: nextOpen,
    heldFlowVal,
  };
};

export default useOhtFcvInterlock;
