import React, { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Download, CheckCircle, Shield, Archive, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { format } from 'date-fns';
import { logError } from '@/lib/errorLogger';
import { downloadDecompressedExportCsv, DataExportRecord } from '@/lib/coldArchiveReader';

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const DataExportSettings: React.FC = () => {
  const [exports, setExports] = useState<DataExportRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from('data_exports')
        .select('*')
        .order('period_start', { ascending: false })
        .limit(48);

      if (error) throw error;
      if (data) {
        setExports(data as unknown as DataExportRecord[]);
      }
    } catch (error) {
      logError('DataExport.loadData', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const downloadExport = async (exp: DataExportRecord) => {
    if (!exp.file_path) return;
    setDownloadingId(exp.id);
    try {
      const fileLabel = exp.month_key
        ? `mohgaon_scada_${exp.month_key}.csv`
        : exp.file_path.split('/').pop()?.replace(/\.csv\.gz$/i, '.csv');
      await downloadDecompressedExportCsv(exp.file_path, exp.compression || 'gzip', fileLabel);

      if (exp.export_type !== 'raw_monthly') {
        await supabase.functions.invoke('export-historian-data', {
          body: { action: 'mark_downloaded', exportId: exp.id },
        });
      }

      toast.success('CSV decompressed & downloaded');
      loadData();
    } catch (error) {
      logError('DataExport.download', error);
      toast.error('Failed to download archive');
    } finally {
      setDownloadingId(null);
    }
  };

  const getStatusBadge = (exp: DataExportRecord) => {
    if (exp.export_type === 'raw_monthly') {
      return (
        <Badge className="bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30 font-medium">
          <Archive className="h-3 w-3 mr-1" />Cold Archive
        </Badge>
      );
    }
    const isExpired = new Date(exp.period_end).getTime() < Date.now() - 3 * 365 * 24 * 60 * 60 * 1000;
    if (exp.status === 'cleaned' || isExpired) {
      return <Badge className="bg-success/20 text-success border-success/30 font-medium"><CheckCircle className="h-3 w-3 mr-1" />Cleaned</Badge>;
    }
    return <Badge className="bg-primary/20 text-primary border-primary/30 font-medium"><Shield className="h-3 w-3 mr-1" />Active</Badge>;
  };

  return (
    <div className="space-y-6">
      {/* Data Retention Policy */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Shield className="h-5 w-5 text-success" />
            Data Retention & Cold Archive Policy
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="p-4 rounded-lg bg-primary/5 border border-primary/20">
              <h4 className="font-semibold text-sm text-primary mb-1">Hot Raw Data (Postgres)</h4>
              <p className="text-xs text-muted-foreground">Kept in live database for <strong>60 days</strong>, then verified & archived to gzipped Storage before pruning</p>
            </div>
            <div className="p-4 rounded-lg bg-success/5 border border-success/20">
              <h4 className="font-semibold text-sm text-success mb-1">Aggregates, Analytics & Alarms</h4>
              <p className="text-xs text-muted-foreground">Preserved in Postgres for <strong>36 months (3 years)</strong> with automated quarterly summary exports</p>
            </div>
            <div className="p-4 rounded-lg bg-cyan-500/5 border border-cyan-500/20">
              <h4 className="font-semibold text-sm text-cyan-600 dark:text-cyan-400 mb-1">Cold Archive (.csv.gz)</h4>
              <p className="text-xs text-muted-foreground"><strong>Seamless UI Access</strong> — Closed months remain permanently readable in History, Sensor Trends, and Excel/CSV Exports</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Export & Archive History */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Download className="h-5 w-5 text-primary" />
            Archive & Export History
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-center text-muted-foreground py-8">Loading...</p>
          ) : exports.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              <Download className="h-10 w-10 mx-auto mb-3 opacity-30" />
              <p className="font-medium">No exports or archives yet</p>
              <p className="text-sm">Monthly cold archives appear here once closed months are archived</p>
            </div>
          ) : (
            <div className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Period</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Records</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead className="w-[50px]"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {exports.map((exp) => (
                    <TableRow key={exp.id}>
                      <TableCell className="font-mono text-xs">
                        {exp.month_key
                          ? exp.month_key
                          : `${format(new Date(exp.period_start), 'dd/MM/yy')} — ${format(new Date(exp.period_end), 'dd/MM/yy')}`}
                      </TableCell>
                      <TableCell className="text-xs">
                        {exp.export_type === 'raw_monthly' ? 'Monthly Raw + Agg' : 'Quarterly Summary'}
                      </TableCell>
                      <TableCell className="font-bold">{exp.record_count?.toLocaleString() || '0'}</TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {formatBytes(exp.compressed_bytes)}
                        {exp.compression === 'gzip' ? ' gz' : ''}
                      </TableCell>
                      <TableCell>{getStatusBadge(exp)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {format(new Date(exp.created_at), 'dd/MM/yy HH:mm')}
                      </TableCell>
                      <TableCell>
                        {exp.file_path && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={downloadingId === exp.id}
                            onClick={() => downloadExport(exp)}
                            className="h-8 w-8 p-0"
                            title="Download CSV (auto-decompressed)"
                          >
                            {downloadingId === exp.id ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Download className="h-4 w-4" />
                            )}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default DataExportSettings;
