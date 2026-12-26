import { useState, useEffect, useRef } from 'react';
import styled from 'styled-components';
import { LoaderCircle, ChevronDown, Check } from 'lucide-react';
import { getDocument, undoActivity } from '../utils/crdt';
import { readActivity, planUndo } from '../utils/activity';
import { getDeviceId, deviceLabel } from '../utils/devices';
import { registerReminder, cancelReminder } from '../utils/push';
import { isSyncing } from '../utils/sync';
import { colors } from '../theme';

const PAGE = 10;
// More devices than this go in a menu instead of a row of buttons.
const MAX_BUTTONS = 3;

const FIELD_LABELS = { name: 'name', notes: 'notes', checklist: 'checklist', tags: 'tags', projectId: 'project' };
const UNDID = { added: 'adding', deleted: 'deleting', completed: 'completing', reopened: 'reopening', edited: 'changes to' };

function listWords(words) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

function RowText({ row }) {
  const name = <strong>{row.name}</strong>;
  if (row.undid) return <>Undid {UNDID[row.undid]} {name}</>;
  switch (row.kind) {
    case 'added': return <>Added {name}</>;
    case 'deleted': return <>Deleted {name}</>;
    case 'completed': return <>Completed {name}</>;
    case 'reopened': return <>Reopened {name}</>;
    default:
      if (row.fields.length === 1 && row.fields[0] === 'name') return <>Renamed {row.before.name || 'a task'} to {name}</>;
      return <>Changed {listWords(row.fields.map(f => FIELD_LABELS[f]))} in {name}</>;
  }
}

function dayLabel(time) {
  const day = new Date(time).toDateString();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === new Date().toDateString()) return 'Today';
  if (day === yesterday.toDateString()) return 'Yesterday';
  return new Date(time).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

const clock = (time) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const who = (device) => (device != null && device === getDeviceId() ? 'This device' : deviceLabel(device));

function DeviceFilter({ devices, selected, onSelect }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (devices.length < 2) return null;
  const label = (id, all) => (id === undefined ? all : who(id) || 'Unknown device');

  if (devices.length <= MAX_BUTTONS) {
    return (
      <Filters>
        {[undefined, ...devices].map(id => (
          <Filter key={id ?? 'all'} $active={selected === id} onClick={() => onSelect(id)}>{label(id, 'All')}</Filter>
        ))}
      </Filters>
    );
  }

  return (
    <Filters ref={ref}>
      <Filter $active={selected !== undefined} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {label(selected, 'All devices')} <Chevron $open={open}><ChevronDown size="0.875rem" /></Chevron>
      </Filter>
      {open && (
        <Menu role="listbox" aria-label="Show activity from">
          {[undefined, ...devices].map(id => (
            <MenuItem
              key={id ?? 'all'}
              role="option"
              aria-selected={selected === id}
              $active={selected === id}
              onClick={() => { onSelect(id); setOpen(false); }}
            >
              <span>{label(id, 'All devices')}</span>
              {selected === id && <Check size="0.875rem" />}
            </MenuItem>
          ))}
        </Menu>
      )}
    </Filters>
  );
}

// `tasks` is only used as a signal that the document may have changed.
export default function Activity({ tasks, onChanged, showToast }) {
  const [device, setDevice] = useState(undefined);
  const [limit, setLimit] = useState(PAGE);
  const [activity, setActivity] = useState(null);
  const [reading, setReading] = useState(true);
  const [confirming, setConfirming] = useState(null); // the row
  const latestRead = useRef(0);

  useEffect(() => {
    const read = ++latestRead.current;
    setReading(true);
    readActivity(getDocument(), {
      limit,
      device,
      // Fill in the first page as it is read; later pages replace it whole.
      onRows: rows => {
        if (read !== latestRead.current) return;
        setActivity(prev => (!prev || prev.partial ? { rows, devices: [], partial: true } : prev));
      },
    })
      .then(result => { if (read === latestRead.current) setActivity(result); })
      .catch(err => {
        console.error('Reading activity failed:', err);
        if (read === latestRead.current) showToast?.('Could not read the activity log.', 'error');
      })
      .finally(() => { if (read === latestRead.current) setReading(false); });
  }, [tasks, limit, device, showToast]);

  const undo = async (row) => {
    setConfirming(null);
    const reminder = row.kind === 'added'
      ? (getDocument().todos || []).find(t => t.id === row.task)?.reminder
      : row.kind === 'deleted' && row.before.reminder;
    await undoActivity(row);
    onChanged?.();
    // Reminders live on the server and have to follow the task.
    if (reminder > Date.now() && isSyncing()) {
      try {
        if (row.kind === 'added') await cancelReminder(row.task);
        else await registerReminder(row.task, row.name, reminder);
      } catch (err) {
        console.warn('Reminder update failed:', err.message);
      }
    }
  };

  const handleUndo = (row) => {
    const { possible, conflict } = planUndo(getDocument(), row);
    if (!possible) showToast?.('Nothing to undo: this is already back to how it was.', 'success');
    else if (conflict) setConfirming(row);
    else undo(row);
  };

  const rows = activity?.rows || [];
  const devices = activity?.devices || [];
  const groups = [];
  for (const row of rows) {
    const label = dayLabel(row.time);
    if (groups.at(-1)?.label !== label) groups.push({ label, rows: [] });
    groups.at(-1).rows.push(row);
  }

  return (
    <Container>
      <DeviceFilter devices={devices} selected={device} onSelect={id => { setDevice(id); setLimit(PAGE); }} />

      {groups.map(group => (
        <div key={group.label}>
          <DayHeader>{group.label}</DayHeader>
          {group.rows.map(row => (
            <Row key={row.key} $undone={row.undone}>
              <div>
                <Text><RowText row={row} /></Text>
                <Who>{[who(row.device), clock(row.time), row.undone && 'undone'].filter(Boolean).join(' · ')}</Who>
              </div>
              {!row.undone && <UndoButton onClick={() => handleUndo(row)}>Undo</UndoButton>}
            </Row>
          ))}
        </div>
      ))}

      {reading && (!activity || activity.partial) && <Spinner><LoaderCircle size="1.25rem" /></Spinner>}
      {activity && !activity.partial && rows.length === 0 && <Note>Nothing here yet.</Note>}
      {activity?.more && (
        <LoadMore disabled={reading} onClick={() => setLimit(l => l + PAGE)}>{reading ? 'Loading...' : 'Load more'}</LoadMore>
      )}
      {activity && !activity.partial && !activity.more && activity.startsAt && (
        <Note>History was compacted {dayLabel(activity.startsAt).replace(/^[TY]/, c => c.toLowerCase())}. Activity starts there.</Note>
      )}

      {confirming && (
        <Backdrop onClick={() => setConfirming(null)}>
          <Dialog role="alertdialog" aria-labelledby="undo-title" onClick={e => e.stopPropagation()}>
            <DialogTitle id="undo-title">Changed since then</DialogTitle>
            <DialogText>
              <strong>{confirming.name}</strong> was changed after this.
              {confirming.kind === 'added'
                ? ' Undoing removes the task with all its changes.'
                : ' Undoing replaces the newer change.'}
            </DialogText>
            <DialogButtons>
              <DialogButton onClick={() => setConfirming(null)}>Cancel</DialogButton>
              <DialogButton $primary onClick={() => undo(confirming)}>Undo anyway</DialogButton>
            </DialogButtons>
          </Dialog>
        </Backdrop>
      )}
    </Container>
  );
}

const Container = styled.div`
  padding: 0.75rem 1.25rem 2rem;
`;

const Filters = styled.div`
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.25rem;
`;

const Filter = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  border: none;
  border-radius: 1rem;
  padding: 0.3125rem 0.75rem;
  font-family: inherit;
  font-size: 0.75rem;
  cursor: pointer;
  color: ${p => p.$active ? '#fff' : '#aaa'};
  background: ${p => p.$active ? colors.coral : '#333'};
`;

const Chevron = styled.span`
  display: flex;
  transition: transform 0.15s ease;
  transform: rotate(${p => p.$open ? 180 : 0}deg);
`;

const Menu = styled.div`
  position: absolute;
  top: calc(100% + 0.375rem);
  left: 0;
  z-index: 100;
  min-width: 13rem;
  max-width: 100%;
  max-height: min(20rem, 55vh);
  overflow-y: auto;
  padding: 0.3125rem;
  background: #333336;
  border-radius: 0.875rem;
  box-shadow: 0 0.625rem 2.5rem rgba(0, 0, 0, 0.6);
`;

const MenuItem = styled.button`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  width: 100%;
  border: none;
  border-radius: 0.625rem;
  padding: 0.5rem 0.75rem;
  background: transparent;
  color: ${p => p.$active ? colors.coral : '#ddd'};
  font-family: inherit;
  font-size: 0.875rem;
  text-align: left;
  cursor: pointer;

  span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  svg { flex-shrink: 0; }
  &:hover { background: #434347; }
`;

const DayHeader = styled.div`
  color: #888;
  font-size: 0.8125rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03rem;
  padding: 1rem 0 0.25rem;
`;

const Row = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.4375rem 0;
  opacity: ${p => p.$undone ? 0.45 : 1};

  > div { min-width: 0; }
`;

const Text = styled.div`
  font-size: 0.9375rem;
  line-height: 1.35;
  color: #ccc;
  overflow-wrap: anywhere;

  strong { font-weight: 600; color: #f2f2f2; }
`;

const Who = styled.div`
  color: #777;
  font-size: 0.6875rem;
  font-style: italic;
  line-height: 1.2;
  margin-top: 0.0625rem;
`;

const UndoButton = styled.button`
  flex-shrink: 0;
  background: transparent;
  color: ${colors.coral};
  border: 1px solid #5a3a28;
  border-radius: 1rem;
  padding: 0.25rem 0.75rem;
  font-family: inherit;
  font-size: 0.75rem;
  cursor: pointer;
`;

const LoadMore = styled.button`
  display: block;
  margin: 1rem auto;
  padding: 0.5rem 1.5rem;
  background: transparent;
  border: 1px solid #444;
  border-radius: 1rem;
  color: #888;
  font-family: inherit;
  font-size: 0.8125rem;
  cursor: pointer;
`;

const Note = styled.div`
  color: #666;
  font-size: 0.8125rem;
  text-align: center;
  padding: 1.25rem 0;
`;

/* CSS keyframes, not framer-motion: see the production scale issue. */
const Spinner = styled.div`
  display: flex;
  justify-content: center;
  padding: 2rem 0;
  color: #666;

  svg { animation: activity-spin 1s linear infinite; }
  @keyframes activity-spin { to { transform: rotate(360deg); } }
`;

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(0, 0, 0, 0.5);
`;

const Dialog = styled.div`
  width: 100%;
  max-width: 24rem;
  background: #333336;
  border-radius: 0.875rem;
  padding: 1.125rem;
  box-shadow: 0 0.625rem 2.5rem rgba(0, 0, 0, 0.6);
`;

const DialogTitle = styled.div`
  font-weight: 600;
`;

const DialogText = styled.p`
  color: #aaa;
  font-size: 0.875rem;
  line-height: 1.45;
  margin: 0.5rem 0 1rem;
  overflow-wrap: anywhere;

  strong { color: #ddd; font-weight: 600; }
`;

const DialogButtons = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
`;

const DialogButton = styled.button`
  border: none;
  border-radius: 0.625rem;
  padding: 0.4375rem 0.875rem;
  font-family: inherit;
  font-size: 0.875rem;
  cursor: pointer;
  color: ${p => p.$primary ? '#fff' : '#ddd'};
  background: ${p => p.$primary ? colors.coral : '#48484b'};
`;
