import React from 'react';
import { AlertTriangle, RotateCcw, Download } from 'lucide-react';

export interface PanelErrorBoundaryProps {
  panelName: string;
  children: React.ReactNode;
  onEmergencyExportTrk?: () => void;
  onErrorCaught?: (error: Error, componentStack: string, panelName: string) => void;
}

interface PanelErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  recoveryKey: number;
}

/**
 * Isolated React Error Boundary for workspace panes (Video, Plots, Data Table, Modals).
 * Prevents a localized render fault from white-screening the desktop workstation and
 * offers 1-click "Recover Panel" + "Emergency Export Current .trk".
 */
export class PanelErrorBoundary extends React.Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  constructor(props: PanelErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
      recoveryKey: 0,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<PanelErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering fault in workspace panel.',
    };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    const stack = errorInfo?.componentStack || '';
    console.warn(`[PANEL-BOUNDARY:${this.props.panelName}] Isolated fault caught:`, error);
    this.props.onErrorCaught?.(error, stack, this.props.panelName);
  }

  private handleRecover = (): void => {
    this.setState((prev) => ({
      hasError: false,
      errorMessage: '',
      recoveryKey: prev.recoveryKey + 1,
    }));
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          data-panel-error-boundary={this.props.panelName}
          className="w-full h-full min-h-[160px] flex flex-col items-center justify-center bg-[#FEF2F2] border border-[#FCA5A5] p-4 text-center text-[#0F172A]"
        >
          <div className="flex items-center gap-2 text-[#B91C1C] font-bold text-xs mb-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{this.props.panelName} Fault Isolated</span>
          </div>
          <p className="text-[11px] text-[#475569] max-w-md mb-3 font-mono break-words">
            {this.state.errorMessage}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleRecover}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[11px] font-semibold rounded-[3px] cursor-pointer transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Recover Panel</span>
            </button>
            {this.props.onEmergencyExportTrk && (
              <button
                type="button"
                onClick={this.props.onEmergencyExportTrk}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#0F172A] hover:bg-[#1E293B] text-white text-[11px] font-semibold rounded-[3px] cursor-pointer transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Emergency Export Current .trk</span>
              </button>
            )}
          </div>
        </div>
      );
    }

    return <React.Fragment key={this.state.recoveryKey}>{this.props.children}</React.Fragment>;
  }
}
