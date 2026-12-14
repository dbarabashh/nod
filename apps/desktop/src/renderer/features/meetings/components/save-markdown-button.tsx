import { useEffect, useState } from 'react';
import { Button, Icon } from '../../../components/ui/index.ts';
import { saveMeetingMarkdown } from '../api.ts';

type SaveStatus = 'idle' | 'saved' | 'failed';

const shownMs = 2_000;

export function SaveMarkdownButton({ meetingId }: { meetingId: string }) {
  const [status, setStatus] = useState<SaveStatus>('idle');

  useEffect(() => {
    if (status === 'idle') {
      return;
    }
    const timer = setTimeout(() => setStatus('idle'), shownMs);
    return () => clearTimeout(timer);
  }, [status]);

  const save = () =>
    void saveMeetingMarkdown(meetingId).then(
      (saved) => setStatus(saved ? 'saved' : 'idle'),
      () => setStatus('failed'),
    );

  return (
    <Button variant="ghost" size="sm" onClick={save}>
      <Icon name={status === 'saved' ? 'check' : 'download'} />
      <span aria-live="polite">
        {status === 'saved'
          ? 'Saved'
          : status === 'failed'
            ? 'Couldn’t save'
            : 'Download .md'}
      </span>
    </Button>
  );
}
