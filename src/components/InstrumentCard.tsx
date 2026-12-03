import React, { useState, useEffect, useRef, memo, useCallback, useMemo } from 'react';
import { useScada, TagData } from '@/contexts/ScadaContext';
import { MohgaonSensor } from '@/config/mohgaonSensors';
import PtGauge from './instruments/PtGauge';
import LevelBar from './instruments/LevelBar';
import FlowIndicator from './instruments/FlowIndicator';
import ValveIcon from './instruments/ValveIcon';
import KwBar from './instruments/KwBar';
import ChlorineAnalyzer from './instruments/ChlorineAnalyzer';
import PhAnalyzer from './instruments/PhAnalyzer';
import TurbidityAnalyzer from './instruments/TurbidityAnalyzer';
import OhtLevelTank from './instruments/OhtLevelTank';
import WtpLevelTank from './instruments/WtpLevelTank';
import TotalizerDisplay from './instruments/TotalizerDisplay';
import IntakePump from './instruments/IntakePump';
import WtpPump from './instruments/WtpPump';
import TemperatureDisplay from './instruments/TemperatureDisplay';
import AlarmSettingsModal, { AlarmSettings } from './AlarmSettingsModal';
import SensorTrendModal from './SensorTrendModal';
import { Button } from '@/components/ui/button';
import { TrendingUp, Wifi, WifiOff, CircleSlash, TriangleAlert } from 'lucide-react';
import { AlarmBellButton } from './AlarmBellButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTagConnection } from '@/hooks/useTagConnection';
import { formatLastSeen } from '@/lib/telemetryQuality';

/**
 * Master UI toggle to control visibility of status indicators (health badges, connection icons, alert borders, live status dots) on instrument cards.
 * Set to `true` anytime you wish to restore all badges (ON, OFF, ZERO, OPEN, CLOSED, FAULT, DELAY) and status icons on cards.
 */
export const SHOW_CARD_STATUS_INDICATOR = false;

interface InstrumentCardProps {
  tag: TagData;
  sensor: MohgaonSensor;
  section: 'intake' | 'oht' | 'wtp';
  index: number;
  pumpComponent?: 'intake' | 'wtp';
}

const InstrumentCard: React.FC<InstrumentCardProps> = memo(({ tag, sensor, section, index, pumpComponent }) => {
  const { updateTagAlarmSettings } = useScada();
  const [isFlickering, setIsFlickering] = useState(false);
  const [showAlarmSettings, setShowAlarmSettings] = useState(false);
  const [showTrends, setShowTrends] = useState(false);
  const prevValue = useRef(tag.value);
  useEffect(() => {
    if (prevValue.current !== tag.value) {
      setIsFlickering(true);
      const timer = setTimeout(() => setIsFlickering(false), 100);
      prevValue.current = tag.value;
      return () => clearTimeout(timer);
    }
  }, [tag.value]);

  // Single shared connection rule (see useTagConnection).
  // 'connected' | 'inactive' | 'stale' | 'fault' | 'no-data'
  const connection = useTagConnection(tag);
  const isOffline = connection === 'no-data';
  const displayValue = isOffline ? 0 : tag.value;
  const formattedTimestamp = isOffline
    ? (tag.lastDataTime ? `Offline · Last: ${formatLastSeen(tag.lastDataTime)}` : 'Offline · No data')
    : formatLastSeen(tag.lastDataTime ?? tag.timestamp);

  const handleAlarmSave = useCallback((settings: AlarmSettings) => {
    updateTagAlarmSettings(section, tag.id, settings);
  }, [updateTagAlarmSettings, section, tag.id]);

  const hasAlarmConfig = tag.alarmEnabled && (tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined);
  const isDigital = sensor.type === 'digital';
  const isTotalizer = sensor.type === 'totalizer';

  const renderInstrument = () => {
    const showNotInstalled = sensor.notInstalled || tag.notInstalled;
    
    if (showNotInstalled && sensor.instrumentType !== 'kw') {
      return (
        <div className="flex flex-col items-center justify-center text-center gap-2 py-4">
          <div className="w-10 h-10 rounded-full bg-muted/50 flex items-center justify-center">
            <span className="text-lg">🚫</span>
          </div>
          <span className="text-xs font-semibold text-muted-foreground">Device Not Installed</span>
        </div>
      );
    }
    
    switch (sensor.instrumentType) {
      case 'pt': {
        const isPt5 = tag.id === 'WTP-PT5';
        const ptSize = isPt5 ? 160 : 130;
        return <PtGauge value={displayValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} size={ptSize} variant={isPt5 ? 'cwph' : 'default'} />;
      }
      case 'combined_pt':
        // Combined Header Pressure — amber/orange, bigger gauge
        return <PtGauge value={displayValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} size={175} variant="combined" />;
      case 'lt':
        if (section === 'oht') {
          return <OhtLevelTank value={displayValue} min={tag.min} max={tag.max} unit={tag.unit} />;
        }
        if (section === 'wtp') {
          const wtpVariant = sensor.id.includes('CW') ? 'clearwater' : 'backwash';
          return <WtpLevelTank value={displayValue} min={tag.min} max={tag.max} unit={tag.unit} variant={wtpVariant} />;
        }
        return <LevelBar value={displayValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} />;
      case 'flow': {
        const flowDir = sensor.id?.toLowerCase().includes('in') ? 'inlet' as const
          : sensor.id?.toLowerCase().includes('out') ? 'outlet' as const
          : undefined;
        return <FlowIndicator value={displayValue} unit={tag.unit} max={tag.max} direction={flowDir} />;
      }
      case 'totalizer':
        return <TotalizerDisplay value={displayValue} unit={tag.unit} />;
      case 'valve':
        return <ValveIcon isOpen={displayValue > 0.5} />;
      case 'kw':
        return (
          <div className="flex flex-col items-center w-full">
            <KwBar value={displayValue} max={tag.max} unit={tag.unit} />
            {showNotInstalled && (
              <span className="text-[10px] font-semibold text-destructive/70 mt-1">Device Not Installed</span>
            )}
          </div>
        );
      case 'pump':
        if (pumpComponent === 'wtp') {
          return <WtpPump isOn={displayValue > 0.5} label={sensor.label} size={100} />;
        }
        return <IntakePump isOn={displayValue > 0.5} label={sensor.label} size={100} />;
      case 'temperature':
        return <TemperatureDisplay value={displayValue} unit={tag.unit} min={tag.min} max={tag.max} />;
      case 'ph':
        return <PhAnalyzer value={displayValue} unit={tag.unit} />;
      case 'turbidity':
        return <TurbidityAnalyzer value={displayValue} max={tag.max} unit={tag.unit} />;
      case 'chlorine':
        return <ChlorineAnalyzer value={displayValue} max={tag.max} unit={tag.unit} />;
      case 'fcv': {
        const fcvOpen = displayValue > 0.5;
        const strokeColor = fcvOpen ? 'hsl(var(--success))' : 'hsl(var(--destructive))';

        return (
          <div className="text-center w-full flex flex-col items-center">
            <div className="relative w-full max-w-[120px] aspect-square mx-auto mb-1.5">
              <svg viewBox="0 0 64 64" className="w-full h-full drop-shadow-sm">
                {/* Background track */}
                <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--muted))" strokeWidth="5" />
                {/* Active arc */}
                <circle cx="32" cy="32" r="28" fill="none" stroke={strokeColor} strokeWidth="5"
                  strokeDasharray={`${fcvOpen ? 175.93 : 0} 175.93`}
                  strokeLinecap="round" transform="rotate(-90 32 32)" className="transition-all duration-500" />
                {/* Pulsing glow ring when valve is open */}
                {fcvOpen && (
                  <circle cx="32" cy="32" r="28" fill="none" stroke={strokeColor} strokeWidth="1.5" opacity="0.3">
                    <animate attributeName="r" values="28;31;28" dur="2s" repeatCount="indefinite" />
                    <animate attributeName="opacity" values="0.3;0.05;0.3" dur="2s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Flow indicator dots moving along the arc when open */}
                {fcvOpen && (
                  <circle r="2" fill={strokeColor} opacity="0.7">
                    <animateMotion dur="2.5s" repeatCount="indefinite"
                      path="M32,4 A28,28 0 0,1 60,32" />
                    <animate attributeName="opacity" values="0;0.8;0" dur="2.5s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Center text: normal OPEN / CLOSED, no % */}
                <text x="32" y="38" textAnchor="middle" className={`text-base font-mono font-bold ${fcvOpen ? 'fill-success' : 'fill-destructive'}`}>
                  {fcvOpen ? 'OPEN' : 'CLOSED'}
                </text>
              </svg>
            </div>
            <div className="flex flex-col items-center gap-1 w-full px-1">
              <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">Valve Status</span>
            </div>
          </div>
        );
      }
      default:
        return (
          <div className="flex items-baseline gap-2">
            <span className={`text-3xl font-mono font-bold scada-value ${isFlickering ? 'value-flicker' : ''}`}>
              {isOffline ? '--.--' : displayValue.toFixed(2)}
            </span>
            <span className="text-xs text-muted-foreground">{tag.unit}</span>
          </div>
        );
    }
  };

  const isPump = sensor.instrumentType === 'pump';
  const isFcv = sensor.instrumentType === 'fcv';

  const getHealthBadge = () => {
    // Always surface offline, fault, and delay warnings so stale cached values are never mistaken for live readings.
    if (connection === 'fault') {
      return <span className="text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider bg-orange-500/15 text-orange-500 border border-orange-500/30">FAULT</span>;
    }
    if (connection === 'stale') {
      return <span className="text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider bg-warning/15 text-warning border border-warning/30">DELAY</span>;
    }
    if (connection === 'no-data') {
      return <span className="text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider bg-destructive/15 text-destructive border border-destructive/30">OFFLINE</span>;
    }

    if (!SHOW_CARD_STATUS_INDICATOR) return null;

    if (isFcv) {
      const isOpen = displayValue > 0.5;
      return (
        <span className={`text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider ${
          isOpen 
            ? 'bg-success/15 text-success border border-success/30' 
            : 'bg-destructive/15 text-destructive border border-destructive/30'
        }`}>
          {isOpen ? 'OPEN' : 'CLOSED'}
        </span>
      );
    }

    // For communicating pumps: binary ON / OFF driven by PT readings.
    if (isPump) {
      const isRunning = displayValue > 0.5;
      return (
        <span className={`text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider ${
          isRunning 
            ? 'bg-success/15 text-success border border-success/30' 
            : 'bg-destructive/15 text-destructive border border-destructive/30'
        }`}>
          {isRunning ? 'ON' : 'OFF'}
        </span>
      );
    }

    // 3-state badge for analog sensors: ON, ZERO, OFF
    let label: string;
    let className: string;
    if (connection === 'connected') {
      label = 'ON';
      className = 'bg-success/15 text-success border border-success/30';
    } else if (connection === 'inactive') {
      label = 'ZERO';
      className = 'bg-sky-500/15 text-sky-500 border border-sky-500/30';
    } else return null;
    return (
      <span className={`text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider ${className}`}>
        {label}
      </span>
    );
  };

  const ConnIcon: React.FC<{ className?: string }> = ({ className }) => {
    if (connection === 'fault') return <TriangleAlert className={`${className} text-orange-500 animate-pulse`} />;
    if (connection === 'stale') return <CircleSlash className={`${className} text-warning animate-pulse`} />;
    if (connection === 'no-data') return <WifiOff className={`${className} text-destructive`} />;

    if (!SHOW_CARD_STATUS_INDICATOR) return null;

    if (isFcv) {
      const isOpen = displayValue > 0.5;
      return (
        <div className={`w-2 h-2 rounded-full shrink-0 ${isOpen ? 'bg-success pulse-live' : 'bg-destructive/70'}`} />
      );
    }
    if (isPump) {
      const isRunning = displayValue > 0.5;
      return (
        <div className={`w-2 h-2 rounded-full shrink-0 ${isRunning ? 'bg-success pulse-live' : 'bg-destructive/70'}`} />
      );
    }
    if (connection === 'connected') return <Wifi className={`${className} text-success`} />;
    if (connection === 'inactive') return <CircleSlash className={`${className} text-sky-500`} />;
    return <WifiOff className={`${className} text-destructive`} />;
  };

  if (isDigital) {
    const isPumpRunning = isPump && displayValue > 0.5;
    return (
      <div
        className={`premium-card rounded-xl p-3 sm:p-4 relative overflow-visible opacity-0 animate-fade-in flex flex-col h-full ${
          connection === 'no-data' ? 'border-destructive/40 opacity-80' : ''
        } ${connection === 'stale' ? 'border-warning/50' : ''} ${connection === 'fault' ? 'border-orange-500/50' : ''} ${SHOW_CARD_STATUS_INDICATOR && !isPump && connection === 'inactive' ? 'border-sky-500/30' : ''}`}
        style={{ animationDelay: `${index * 40}ms` }}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2">
            <div className="flex items-center gap-1 min-w-0">
              <ConnIcon className="w-2.5 h-2.5 sm:w-3 sm:h-3 shrink-0" />
              <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
            </div>
            {getHealthBadge()}
          </div>
          <div className={`flex-1 flex items-center justify-center ${isOffline ? 'opacity-45 grayscale' : ''}`}>
            {renderInstrument()}
          </div>
          <div className="flex items-center gap-1 mt-1">
            {SHOW_CARD_STATUS_INDICATOR && (isPump ? isPumpRunning : isFcv ? displayValue > 0.5 : connection === 'connected') && (
              <div className="w-1.5 h-1.5 rounded-full bg-success pulse-live shrink-0" />
            )}
            <span className={`text-[9px] sm:text-[10px] font-mono truncate ${isOffline ? 'text-destructive/80' : 'text-muted-foreground'}`}>{formattedTimestamp}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className={`
          premium-card rounded-xl p-2 sm:p-3 relative overflow-visible cursor-pointer
          opacity-0 animate-fade-in
          flex flex-col h-full
          ${connection === 'no-data' ? 'border-destructive/40' : ''}
          ${connection === 'stale' ? 'border-warning/50' : ''}
          ${connection === 'fault' ? 'border-orange-500/50' : ''}
          ${SHOW_CARD_STATUS_INDICATOR && connection === 'inactive' ? 'border-sky-500/30' : ''}
        `}
        style={{ animationDelay: `${index * 40}ms` }}
        onClick={() => setShowTrends(true)}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2 shrink-0">
            <div className="flex items-center gap-1 min-w-0">
              <ConnIcon className="w-2.5 h-2.5 sm:w-3 sm:h-3 shrink-0" />
              <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
              {getHealthBadge()}
            </div>
            <div className="flex gap-0 sm:gap-0.5 shrink-0">
              <Tooltip delayDuration={150}>
                  <TooltipTrigger asChild>
                    <Button variant="ghost" size="icon" className="h-5 w-5 sm:h-6 sm:w-6 hover:bg-primary/10"
                      onClick={(e) => { e.stopPropagation(); setShowTrends(true); }}>
                      <TrendingUp className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="z-[100]"><p>📈 View Trends</p></TooltipContent>
                </Tooltip>
              <AlarmBellButton 
                hasAlarmConfig={hasAlarmConfig} 
                onClick={(e) => { e.stopPropagation(); setShowAlarmSettings(true); }} 
                className="h-5 w-5 sm:h-6 sm:w-6"
                iconClassName="h-3 w-3"
              />
            </div>
          </div>

          <div className={`flex-1 flex items-center justify-center py-0.5 sm:py-1 overflow-hidden ${isOffline ? 'opacity-45 grayscale' : ''}`}>
            {renderInstrument()}
          </div>

          <div className="shrink-0 mt-auto">
            {(tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined) && (
              <div className="flex gap-0.5 sm:gap-1 text-xs mt-1">
                {tag.highSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && displayValue > tag.highSetpoint ? 'bg-destructive/20 text-destructive' : 'bg-secondary text-muted-foreground'}`}>
                    H:{tag.highSetpoint}
                  </span>
                )}
                {tag.lowSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && displayValue < tag.lowSetpoint ? 'bg-warning/20 text-warning' : 'bg-secondary text-muted-foreground'}`}>
                    L:{tag.lowSetpoint}
                  </span>
                )}
              </div>
            )}

            <div className="flex items-center gap-1 mt-1">
              {SHOW_CARD_STATUS_INDICATOR && connection === 'connected' && <div className="w-1.5 h-1.5 rounded-full bg-success pulse-live shrink-0" />}
              <span className={`text-[9px] sm:text-[10px] font-mono truncate ${isOffline ? 'text-destructive/80' : 'text-muted-foreground'}`}>{formattedTimestamp}</span>
            </div>
          </div>
        </div>
      </div>

      {showAlarmSettings && (
        <AlarmSettingsModal open={showAlarmSettings} onOpenChange={setShowAlarmSettings}
          tag={tag} section={section} onSave={handleAlarmSave} />
      )}
      {showTrends && (
        <SensorTrendModal open={showTrends} onOpenChange={setShowTrends}
          tagId={tag.id} label={tag.label} unit={tag.unit} section={section}
          highSetpoint={tag.highSetpoint} lowSetpoint={tag.lowSetpoint} currentValue={displayValue} />
      )}
    </>
  );
}, (prev, next) => {
  return (
    prev.tag.value === next.tag.value &&
    prev.tag.timestamp === next.tag.timestamp &&
    prev.tag.highSetpoint === next.tag.highSetpoint &&
    prev.tag.lowSetpoint === next.tag.lowSetpoint &&
    prev.tag.alarmEnabled === next.tag.alarmEnabled &&
    prev.tag.status === next.tag.status &&
    (prev.tag as any).statusDetail === (next.tag as any).statusDetail &&
    prev.sensor.id === next.sensor.id &&
    prev.section === next.section &&
    prev.index === next.index
  );
});

InstrumentCard.displayName = 'InstrumentCard';

export default InstrumentCard;
