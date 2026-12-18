import { useEffect, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import { logError } from '@/lib/errorLogger';
import { downloadDecompressedExportCsv, DataExportRecord } from '@/lib/coldArchiveReader';

/**
 * Checks for pending quarterly summary data exports on app load.
 * Monthly raw_monthly cold archives are handled silently in Storage.
 */
export const useAutoExportDownload = () => {
  const hasChecked = useRef(false);

  useEffect(() => {
    if (hasChecked.current) return;
    hasChecked.current = true;

    const checkPendingExports = async () => {
      try {
        const { data: pendingExports } = await supabase
          .from('data_exports')
          .select('*')
          .eq('export_type', 'quarterly_summary')
          .eq('downloaded', false)
          .eq('status', 'exported')
          .order('created_at', { ascending: false })
          .limit(1);

        if (pendingExports && pendingExports.length > 0) {
          const exp = pendingExports[0] as unknown as DataExportRecord;

          toast.info(
            `📊 Data export available (${exp.record_count?.toLocaleString() || 0} records)`,
            {
              duration: 15000,
              action: {
                label: 'Download Now',
                onClick: async () => {
                  try {
                    if (!exp.file_path) throw new Error('Missing file path');
                    await downloadDecompressedExportCsv(exp.file_path, exp.compression || 'gzip');

                    await supabase.functions.invoke('export-historian-data', {
                      body: { action: 'mark_downloaded', exportId: exp.id },
                    });

                    toast.success('Download started — export confirmed');
                  } catch (error) {
                    logError('AutoExportDownload', error);
                    toast.error('Failed to download export');
                  }
                },
              },
            }
          );
        }
      } catch (error) {
        logError('AutoExportDownload.check', error);
      }
    };

    const timer = setTimeout(checkPendingExports, 5000);
    return () => clearTimeout(timer);
  }, []);
};
