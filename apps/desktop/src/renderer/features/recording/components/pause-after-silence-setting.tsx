import { Button, Field, Select } from '../../../components/ui/index.ts';
import { pauseAfterSilenceChoices } from '../../../../shared/ipc.ts';
import { useAction } from '../../../lib/use-action.ts';
import { useAsync } from '../../../lib/use-async.ts';
import { getAppState, setPauseAfterSilence } from '../api.ts';

const never = 'never';

export function PauseAfterSilenceSetting() {
  const { state, setState, retry } = useAsync(getAppState);
  const { busy, error, run } = useAction();

  if (state.status === 'loading') {
    return null;
  }
  if (state.status === 'error') {
    return (
      <section className="pause-after-silence" aria-label="Silence">
        <p className="pause-after-silence__note" role="alert">
          This setting couldn’t be loaded.
        </p>
        <div>
          <Button size="sm" onClick={retry}>
            Try again
          </Button>
        </div>
      </section>
    );
  }
  const minutes = state.value.pauseAfterSilenceMinutes;

  return (
    <section className="pause-after-silence" aria-label="Silence">
      <Field
        label="Pause a recording when nobody speaks"
        hint="Nod warns a minute before it pauses, and speech or one click keeps the recording going. A paused meeting can be resumed, but what is said while it is paused isn’t transcribed, because audio is never kept."
        error={error ?? undefined}
      >
        {(control) => (
          <Select
            {...control}
            value={minutes === null ? never : String(minutes)}
            disabled={busy}
            onChange={(event) => {
              const chosen =
                event.target.value === never
                  ? null
                  : Number(event.target.value);
              run(async () =>
                setState({
                  status: 'ready',
                  value: await setPauseAfterSilence(chosen),
                }),
              );
            }}
          >
            {pauseAfterSilenceChoices.map((choice) => (
              <option key={choice} value={String(choice)}>
                After {choice} minutes
              </option>
            ))}
            <option value={never}>Never</option>
          </Select>
        )}
      </Field>
    </section>
  );
}
