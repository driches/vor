import { useEffect, useState } from 'react';
import { useStdout } from 'ink';

export interface TerminalSize {
  columns: number;
  rows: number;
}

export function useTerminalSize(): TerminalSize {
  const { stdout } = useStdout();
  const [size, setSize] = useState<TerminalSize>(() => ({
    columns: stdout.columns && stdout.columns > 0 ? stdout.columns : 120,
    rows: stdout.rows && stdout.rows > 0 ? stdout.rows : 36,
  }));

  useEffect(() => {
    const onResize = () => {
      setSize({
        columns: stdout.columns && stdout.columns > 0 ? stdout.columns : 120,
        rows: stdout.rows && stdout.rows > 0 ? stdout.rows : 36,
      });
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  return size;
}
