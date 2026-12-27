import React, { useState, useEffect, useRef } from 'react';
import styled from 'styled-components';
import QRCode from 'react-qr-code';
import { Html5Qrcode } from 'html5-qrcode';
import { X, LoaderCircle } from 'lucide-react';
import {
  getSyncConfig, isSyncing,
  pairWithServer, pairWithInvite, pushAllLocalChanges,
  createInvite, initSync, clearSyncConfig, teardownSync, pullSnapshot, recoverSync, compactHistory, getSpaceInfo, updateDeviceName, deleteDevice,
  createCheckout, getCheckoutCountries, createSelfHostedSpace, renewSubscription, cancelSubscription, withdrawSubscription,
} from '../utils/sync';
import { getEncryptionKey, exportEncryptionKey, importEncryptionKey } from '../utils/crypto';
import { resetCRDT } from '../utils/crdt';
import { subscribeToPush } from '../utils/push';

function generateDeviceToken() {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

function QRScanner({ onScan, onError }) {
  const scannerRef = useRef(null);
  const stoppedRef = useRef(false);

  useEffect(() => {
    const id = 'qr-reader';
    const scanner = new Html5Qrcode(id);
    scannerRef.current = scanner;

    scanner.start(
      { facingMode: 'environment' },
      { fps: 5, qrbox: { width: 250, height: 250 }, aspectRatio: 1 },
      (text) => {
        if (stoppedRef.current) return;
        stoppedRef.current = true;
        try { scanner.stop().catch(() => {}); } catch (e) {}
        onScan(text);
      },
      () => {},
    ).catch((err) => {
      onError(err.message || 'Camera access denied');
    });

    return () => {
      if (stoppedRef.current) return;
      stoppedRef.current = true;
      try { scanner.stop().catch(() => {}); } catch (e) {}
    };
  }, []);

  return <ScannerContainer id="qr-reader" />;
}

function HomeScreenHint() {
  return (
    <NotificationStatus style={{ color: '#aaa' }}>
      Want reminders on this iPhone or iPad? Tap Share, then “Add to Home Screen”, and open stꝋf from there. It starts
      out empty: choose Add Device here, and Join via Invite there.
    </NotificationStatus>
  );
}

export default function Sync({ onConnect, onRemoteChanges }) {
  const [view, setView] = useState('main');
  const [pairInput, setPairInput] = useState('');
  const [inviteQR, setInviteQR] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [recoverState, setRecoverState] = useState('idle');
  const [recoverProgress, setRecoverProgress] = useState(null);
  const [compactState, setCompactState] = useState('idle');
  const [compactResult, setCompactResult] = useState(null);
  const [copyState, setCopyState] = useState('idle');
  const [synced, setSynced] = useState(isSyncing());
  const [spaceInfo, setSpaceInfo] = useState(null);
  const [withdrawal, setWithdrawal] = useState({ name: '', email: '' });
  const [buying, setBuying] = useState(null); // { renewing, countries, country }
  const [pushStatus, setPushStatus] = useState(() => {
    if (typeof Notification === 'undefined' || !('PushManager' in window)) {
      // iPhone and iPad only allow notifications from the home screen.
      const apple = /iPhone|iPad|iPod/.test(navigator.userAgent)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
      return apple && !installed ? 'homescreen' : 'unsupported';
    }
    return Notification.permission;
  });

  useEffect(() => {
    if (synced && view === 'main') {
      getSpaceInfo().then(setSpaceInfo).catch(e => setError(e.message));
    }
  }, [synced, view]);

  // Handle checkout return
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('checkout') === 'cancel') {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  const handleWithdraw = async () => {
    try {
      setError('');
      setLoading(true);
      setWithdrawal({ ...withdrawal, receipt: await withdrawSubscription(withdrawal) });
      setView('withdrawn');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const startCheckout = async (renewing, country, startNow) => {
    try {
      setError('');
      const { sessionUrl } = renewing ? await renewSubscription(country, startNow) : await createCheckout(country, startNow);
      window.location.href = sessionUrl;
    } catch (err) {
      setError(err.message);
    }
  };

  // Some countries have to be chosen before the payment page.
  const beginCheckout = async (renewing) => {
    try {
      setError('');
      const countries = await getCheckoutCountries({ renewing });
      if (!countries) return startCheckout(renewing);
      const guess = navigator.language.split('-')[1]?.toUpperCase();
      setBuying({ renewing, countries, country: countries.includes(guess) ? guess : '' });
      setView('country');
    } catch (err) {
      setError(err.message);
    }
  };
  const handlePurchase = () => beginCheckout(false);
  const handleRenew = () => beginCheckout(true);

  // Self-host: create space on custom server
  const handleSelfHost = async (url) => {
    try {
      setError('');
      setLoading(true);
      const { serverUrl, pairingToken } = await createSelfHostedSpace(url);
      const deviceToken = generateDeviceToken();
      await getEncryptionKey();
      await pairWithServer(serverUrl, pairingToken, deviceToken);
      await pushAllLocalChanges();
      await initSync(onRemoteChanges);
      setSynced(true);
      setView('paired');
    } catch (err) {
      if (err.message === 'standalone_space_exists') {
        setError('This server is in standalone mode and already has a space. Use "Join via Invite" from an existing device.');
      } else {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePairWithInvite = async (input) => {
    try {
      setError('');
      const parsed = JSON.parse(input);
      const { url, encryptionKey, inviteToken } = parsed;
      if (!url || !encryptionKey || !inviteToken) throw new Error('Invalid invite data');

      const ok = window.confirm(
        'Joining via invite will replace all local data with data from the server. Continue?'
      );
      if (!ok) return;

      await importEncryptionKey(encryptionKey);
      const deviceToken = generateDeviceToken();
      await pairWithInvite(url, inviteToken, deviceToken);
      await resetCRDT();
      await pullSnapshot();
      await initSync(onRemoteChanges);
      setSynced(true);
      setView('paired');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleCreateInvite = async () => {
    try {
      setError('');
      const inviteToken = await createInvite();
      const encryptionKey = await exportEncryptionKey();
      const config = getSyncConfig();
      const data = JSON.stringify({
        url: config.serverUrl,
        encryptionKey,
        inviteToken,
      });
      setInviteQR(data);
      setView('invite-show');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDisconnect = () => {
    const isPaid = spaceInfo?.subscription;
    const msg = isPaid
      ? 'You have an active subscription. Disconnecting will remove this device from the space but your subscription will continue. You can manage it from your Stripe receipt email.\n\nDisconnect?'
      : 'Disconnect from sync server?';
    if (!window.confirm(msg)) return;
    teardownSync();
    clearSyncConfig();
    setSynced(false);
    setSpaceInfo(null);
  };

  const handleEnableNotifications = async () => {
    try {
      await subscribeToPush();
      setPushStatus(Notification.permission);
    } catch (e) {
      console.warn('Push subscribe failed:', e);
      setPushStatus(Notification.permission);
    }
  };

  // --- Views ---

  if (view === 'paired') {
    return (
      <Container>
        <Status $ok>Connected</Status>
        <Subtitle>Sync is set up and running</Subtitle>
        {pushStatus === 'default' && (
          <Actions>
            <ActionButton onClick={handleEnableNotifications}>Enable Notifications</ActionButton>
            <ActionButtonSecondary onClick={() => onConnect?.()}>Skip</ActionButtonSecondary>
          </Actions>
        )}
        {pushStatus === 'granted' && (
          <Actions>
            <NotificationStatus>Notifications enabled</NotificationStatus>
            <ActionButton onClick={() => onConnect?.()}>Done</ActionButton>
          </Actions>
        )}
        {['denied', 'unsupported', 'homescreen'].includes(pushStatus) && (
          <Actions>
            {pushStatus === 'homescreen' && <HomeScreenHint />}
            <ActionButton onClick={() => onConnect?.()}>Done</ActionButton>
          </Actions>
        )}
      </Container>
    );
  }

  if (view === 'country' && buying) {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    const options = buying.countries.map(code => [code, names.of(code)]).sort((a, b) => a[1].localeCompare(b[1]));
    return (
      <Container>
        <Subtitle>Which country do you live in?</Subtitle>
        <CountrySelect
          aria-label="Country"
          value={buying.country}
          onChange={e => setBuying({ ...buying, country: e.target.value })}
        >
          <option value="">Choose...</option>
          {options.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </CountrySelect>
        <Subtitle>Is your country missing? We cannot sell there yet.</Subtitle>
        <SmallPrint>
          $20 per year, taxes included. It renews every year until you cancel, which you can do here at any time.
          You can also <a href="https://stufapp.net/withdraw/" target="_blank" rel="noopener">change your mind</a> within
          14 days and get all your money back.
        </SmallPrint>
        {buying.country === 'NO' && (
          <SmallPrint as="div" lang="nb">
            <strong>På norsk:</strong> Sync koster 20 dollar i året, alle avgifter inkludert. Du ser beløpet i kroner før
            du betaler. Abonnementet fornyes hvert år til du sier det opp, og det kan du gjøre her når som helst. Du har{' '}
            <a href="https://stufapp.net/withdraw/#norsk" target="_blank" rel="noopener">angrerett</a> i 14 dager og får alle
            pengene tilbake. Avkrysningen under betyr at du vil at tjenesten skal starte med en gang, og vet at du fortsatt
            kan angre innen 14 dager. Selger er Surf Labs AS, org.nr. 927 669 277, Frøyerhagen 8, 4328 Sandnes,
            support@stufapp.net, telefon +47 470 11 554. Betaling, kvittering og mva håndteres av Sold through Link, LLC, et Stripe-selskap.
          </SmallPrint>
        )}
        <StartNow>
          <input
            type="checkbox"
            checked={buying.startNow || false}
            onChange={e => setBuying({ ...buying, startNow: e.target.checked })}
          />
          <span>Start right away. I know I can still change my mind within 14 days and get all my money back.</span>
        </StartNow>
        <SmallPrint>
          By continuing you accept the <a href="https://stufapp.net/terms/" target="_blank" rel="noopener">terms</a>. The{' '}
          <a href="https://stufapp.net/privacy/" target="_blank" rel="noopener">privacy notice</a> says what we keep about you.
        </SmallPrint>
        {error && <ErrorText>{error}</ErrorText>}
        <Actions>
          <ActionButton disabled={!buying.country || !buying.startNow} onClick={() => startCheckout(buying.renewing, buying.country, true)}>
            Continue to payment
          </ActionButton>
          <ActionButtonSecondary onClick={() => { setError(''); setBuying(null); setView('main'); }}>Back</ActionButtonSecondary>
        </Actions>
        <SmallPrint>
          Sold and delivered by Surf Labs AS, organisation number 927 669 277, Frøyerhagen 8, 4328 Sandnes, Norway,
          support@stufapp.net, +47 470 11 554. Payment, receipt and tax are handled by Sold through Link, LLC,
          a Stripe company, so its name appears on your receipt and card statement.
        </SmallPrint>
      </Container>
    );
  }

  if (view === 'withdraw') {
    return (
      <Container>
        <Status>Withdraw from the purchase</Status>
        <Subtitle>
          You get all your money back, to the card or account you paid with, within 14 days. Sync stops now, on all
          devices. The tasks on each device stay there. You do not have to say why.
        </Subtitle>
        <Subtitle>You withdraw from: stuf Sync &amp; Backup, one year.</Subtitle>
        <Field>
          Your name
          <input autoComplete="name" maxLength={200} value={withdrawal.name} onChange={e => setWithdrawal({ ...withdrawal, name: e.target.value })} />
        </Field>
        <Field>
          Where we send the confirmation
          <input type="email" autoComplete="email" maxLength={254} placeholder="you@example.com" value={withdrawal.email} onChange={e => setWithdrawal({ ...withdrawal, email: e.target.value })} />
        </Field>
        {error && <ErrorText>{error}</ErrorText>}
        <Actions>
          <ActionButton disabled={loading || !withdrawal.name.trim() || !withdrawal.email.trim()} onClick={handleWithdraw}>{loading ? 'Withdrawing...' : 'Confirm withdrawal'}</ActionButton>
          <ActionButtonSecondary onClick={() => { setError(''); setView('main'); }}>Keep sync</ActionButtonSecondary>
        </Actions>
      </Container>
    );
  }

  if (view === 'withdrawn') {
    return (
      <Container>
        <Status>We have received your withdrawal</Status>
        <Subtitle>
          Received {new Date(withdrawal.receipt.receivedAt).toLocaleString()}. We are sending a confirmation to{' '}
          {withdrawal.receipt.email}. All your money goes back to the card or account you paid with, within 14 days.
        </Subtitle>
        <Actions><ActionButton onClick={() => setView('main')}>Done</ActionButton></Actions>
      </Container>
    );
  }

  if (synced && view === 'main') {
    const config = getSyncConfig();
    return (
      <Container>
        {/* Only claims a connection when the server has answered. */}
        {spaceInfo?.active === false ? <Status>Sync has ended</Status>
          : spaceInfo ? <Status $ok>Connected</Status> : <Status>{error ? 'Not connected' : 'Connecting...'}</Status>}
        <ServerUrl>{config?.serverUrl}</ServerUrl>
        {spaceInfo && (
          <SpaceInfoSection>
            {spaceInfo.subscription && (
              <>
                <SpaceInfoLabel>Subscription</SpaceInfoLabel>
                <SubscriptionBadge status={spaceInfo.subscription.status}>
                  {spaceInfo.subscription.status === 'canceled' ? 'ended' : spaceInfo.subscription.cancelAtPeriodEnd
                    ? `cancels ${new Date(spaceInfo.subscription.currentPeriodEnd).toLocaleDateString()}`
                    : `${spaceInfo.subscription.status} until ${new Date(spaceInfo.subscription.currentPeriodEnd).toLocaleDateString()}`
                  }
                </SubscriptionBadge>
              </>
            )}
            {!spaceInfo.subscription && spaceInfo.expiresAt && (
              <>
                <SpaceInfoLabel>Prepaid</SpaceInfoLabel>
                <SubscriptionBadge status={spaceInfo.active ? 'active' : 'expired'}>
                  {`${spaceInfo.active ? 'active until' : 'ended'} ${new Date(spaceInfo.expiresAt).toLocaleDateString()}`}
                </SubscriptionBadge>
              </>
            )}
            <SpaceInfoLabel>Space</SpaceInfoLabel>
            <SpaceInfoValue>{spaceInfo.spaceId}</SpaceInfoValue>
            <SpaceInfoLabel>Format</SpaceInfoLabel>
            <SpaceInfoValue>v{spaceInfo.formatVersion || '?'}</SpaceInfoValue>
            <SpaceInfoLabel>Devices</SpaceInfoLabel>
            {spaceInfo.devices.map((d, i) => (
              <DeviceRow key={d.id}>
                {d.id === spaceInfo.currentDeviceId ? (
                  <>
                    <DeviceNameInput
                      defaultValue={d.name || ''}
                      placeholder={`Device ${i + 1}`}
                      onBlur={async (e) => {
                        const val = e.target.value.trim();
                        if (val && val !== d.name) {
                          await updateDeviceName(val);
                          setSpaceInfo(prev => ({
                            ...prev,
                            devices: prev.devices.map(dd => dd.id === d.id ? { ...dd, name: val } : dd),
                          }));
                        }
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
                    />
                    <DeviceBadge>this device</DeviceBadge>
                  </>
                ) : (
                  <>
                    <DeviceName>{d.name || `Device ${i + 1}`}</DeviceName>
                    <DeleteDeviceButton onClick={async () => {
                      if (!window.confirm(`Remove "${d.name || `Device ${i + 1}`}"?`)) return;
                      try {
                        await deleteDevice(d.id);
                        setSpaceInfo(prev => ({
                          ...prev,
                          devices: prev.devices.filter(dd => dd.id !== d.id),
                        }));
                      } catch (err) { setError(err.message); }
                    }}><X size="0.875rem" /></DeleteDeviceButton>
                  </>
                )}
              </DeviceRow>
            ))}
          </SpaceInfoSection>
        )}
        {error && <ErrorText>
          {error}
          {/failed to fetch|load failed|networkerror/i.test(error) && <>
            {' '}Check your connection. For a local sync server, also check that
            this site is allowed Local Network Access in your browser's site settings,
            then reload and try Recover Sync.
          </>}
        </ErrorText>}
        <Actions>
          {pushStatus === 'default' && (
            <ActionButton onClick={handleEnableNotifications}>Enable Notifications</ActionButton>
          )}
          {pushStatus === 'granted' && (
            <NotificationStatus>Notifications enabled</NotificationStatus>
          )}
          {pushStatus === 'homescreen' && <HomeScreenHint />}
          {pushStatus === 'denied' && (
            <NotificationStatus style={{ color: '#ff453a' }}>Notifications blocked (change in system settings)</NotificationStatus>
          )}
          <ActionButton onClick={handleCreateInvite}>Add Device</ActionButton>
          {spaceInfo?.subscription && (spaceInfo.subscription.status !== 'active' ||
            (spaceInfo.subscription.currentPeriodEnd && spaceInfo.subscription.currentPeriodEnd - Date.now() < 60 * 86400000)) && (
            <ActionButton onClick={handleRenew}>Renew Subscription</ActionButton>
          )}
          {!spaceInfo?.subscription && spaceInfo?.expiresAt && spaceInfo.expiresAt - Date.now() < 14 * 86400000 && (
            <ActionButton onClick={handleRenew}>Continue with Subscription</ActionButton>
          )}
          {spaceInfo?.subscription && spaceInfo.subscription.status === 'active' && !spaceInfo.subscription.cancelAtPeriodEnd && (
            <ActionButtonSecondary onClick={async () => {
              if (!window.confirm('Cancel subscription? Sync will remain active until the current period ends.')) return;
              try {
                await cancelSubscription();
                const info = await getSpaceInfo();
                setSpaceInfo(info);
              } catch (err) { setError(err.message); }
            }}>Cancel Subscription</ActionButtonSecondary>
          )}
          <ActionButtonSecondary disabled={recoverState === 'loading'} onClick={async () => {
            if (!window.confirm('Recover Sync fetches the server snapshot, merges it with this device\'s data and uploads anything the server is missing. Safe to run any time. Continue?')) return;
            setError('');
            setRecoverState('loading');
            setRecoverProgress(null);
            try {
              const total = await recoverSync((done, all) => {
                setRecoverProgress({ done, total: all });
              });
              onRemoteChanges?.();
              setRecoverState('done');
              setRecoverProgress({ done: total, total });
              setTimeout(() => { setRecoverState('idle'); setRecoverProgress(null); }, 3000);
            } catch (err) {
              setError(err.message);
              setRecoverState('idle');
              setRecoverProgress(null);
            }
          }}>
            {recoverState === 'loading' && <Spinner><LoaderCircle size="1rem" /></Spinner>}
            {recoverState === 'loading'
              ? (recoverProgress ? `Recovering ${recoverProgress.done}/${recoverProgress.total}...` : 'Recovering...')
              : recoverState === 'done' ? 'Done!' : 'Recover Sync'}
          </ActionButtonSecondary>
          <ActionButtonSecondary disabled={compactState === 'loading' || recoverState === 'loading'} onClick={async () => {
            if (!window.confirm('Compact History replaces the shared document with a fresh copy of the current state, dropping the edit history. This also empties Activity, so earlier changes can no longer be undone. It makes the app faster and lighter on every device. Run it from a desktop when all devices are in sync. Continue?')) return;
            setCompactState('loading');
            setCompactResult(null);
            try {
              const result = await compactHistory();
              onRemoteChanges?.();
              setCompactState('done');
              setCompactResult(result);
              setTimeout(() => { setCompactState('idle'); setCompactResult(null); }, 6000);
            } catch (err) {
              setError(err.message);
              setCompactState('idle');
            }
          }}>
            {compactState === 'loading' && <Spinner><LoaderCircle size="1rem" /></Spinner>}
            {compactState === 'loading' ? 'Compacting...'
              : compactState === 'done' ? `Done: ${compactResult?.before ?? '?'} → ${compactResult?.after ?? '?'} changes`
              : 'Compact History'}
          </ActionButtonSecondary>
          {spaceInfo?.subscription?.withdrawUntil && spaceInfo.subscription.status !== 'canceled' && (
            <>
              <ActionButtonSecondary onClick={() => { setError(''); setView('withdraw'); }}>
                Withdraw from contract here
              </ActionButtonSecondary>
              <PriceNote>Until {new Date(spaceInfo.subscription.withdrawUntil).toLocaleDateString()} you can change your mind and get all your money back.</PriceNote>
            </>
          )}
          <DisconnectButton onClick={handleDisconnect}>Disconnect</DisconnectButton>
        </Actions>
      </Container>
    );
  }

  if (view === 'invite-show') {
    return (
      <Container>
        <Subtitle>Scan this from the new device</Subtitle>
        {inviteQR && (
          <QRContainer>
            <QRCode value={inviteQR} size={280} bgColor="#ffffff" fgColor="#000000" />
          </QRContainer>
        )}
        <ManualCode>{inviteQR}</ManualCode>
        <Actions>
          <ActionButton disabled={copyState === 'loading'} onClick={async () => {
            setCopyState('loading');
            try {
              await navigator.clipboard.writeText(inviteQR);
              setCopyState('done');
              setTimeout(() => setCopyState('idle'), 2000);
            } catch (err) {
              setCopyState('error');
              setTimeout(() => setCopyState('idle'), 2000);
            }
          }}>
            {copyState === 'loading' && <Spinner><LoaderCircle size="1rem" /></Spinner>}
            {copyState === 'loading' ? 'Copying...' : copyState === 'done' ? 'Copied!' : copyState === 'error' ? 'Failed to copy' : 'Copy'}
          </ActionButton>
          <ActionButtonSecondary onClick={() => setView('main')}>Done</ActionButtonSecondary>
        </Actions>
      </Container>
    );
  }

  // QR scanner views (invite only)
  if (view === 'invite-scan') {
    return (
      <Container>
        <Subtitle>Scan invite QR code</Subtitle>
        <QRScanner
          onScan={(text) => handlePairWithInvite(text)}
          onError={(msg) => setError(msg)}
        />
        {error && <ErrorText>{error}</ErrorText>}
        <Actions>
          <ActionButtonSecondary onClick={() => { setError(''); setView('invite-manual'); }}>
            Paste manually
          </ActionButtonSecondary>
          <ActionButtonSecondary onClick={() => { setView('main'); setError(''); }}>
            Cancel
          </ActionButtonSecondary>
        </Actions>
      </Container>
    );
  }

  // Manual paste views (invite only)
  if (view === 'invite-manual') {
    return (
      <Container>
        <Subtitle>Paste invite QR data</Subtitle>
        <Input
          value={pairInput}
          onChange={(e) => setPairInput(e.target.value)}
          placeholder='Paste invite data...'
        />
        {error && <ErrorText>{error}</ErrorText>}
        <Actions>
          <ActionButton onClick={() => handlePairWithInvite(pairInput)}>
            Connect
          </ActionButton>
          <ActionButtonSecondary onClick={() => { setError(''); setView('invite-scan'); }}>
            Scan QR code
          </ActionButtonSecondary>
          <ActionButtonSecondary onClick={() => { setView('main'); setError(''); }}>
            Cancel
          </ActionButtonSecondary>
        </Actions>
      </Container>
    );
  }

  // Self-host: enter server URL
  if (view === 'self-host') {
    return (
      <Container>
        <Subtitle>Enter your sync server URL</Subtitle>
        <UrlInput
          value={pairInput}
          onChange={(e) => setPairInput(e.target.value)}
          placeholder='https://sync.example.com'
        />
        {error && <ErrorText>{error}</ErrorText>}
        <Actions>
          <ActionButton disabled={loading} onClick={() => handleSelfHost(pairInput)}>
            {loading && <Spinner><LoaderCircle size="1rem" /></Spinner>}
            {loading ? 'Connecting...' : 'Connect'}
          </ActionButton>
          <ActionButtonSecondary onClick={() => { setView('main'); setError(''); setPairInput(''); }}>
            Back
          </ActionButtonSecondary>
        </Actions>
      </Container>
    );
  }

  // Main view (not synced) — the new choice screen
  return (
    <Container>
      <Subtitle>Sync your stꝋf across devices with end-to-end encryption</Subtitle>
      {error && <ErrorText>{error}</ErrorText>}
      <Actions>
        <ActionButton onClick={handlePurchase}>
          Purchase Sync & Backup
        </ActionButton>
        <PriceNote>$20 per year, taxes included, for all your devices and your AI agent. Cancel any time.</PriceNote>
        <Divider><DividerLine /><DividerText>or</DividerText><DividerLine /></Divider>
        <ActionButtonSecondary onClick={() => setView('self-host')}>
          Self-host Sync Server
        </ActionButtonSecondary>
        <ActionButtonSecondary onClick={() => setView('invite-scan')}>
          Join via Invite
        </ActionButtonSecondary>
      </Actions>
    </Container>
  );
}

const Container = styled.div`
  padding: 1rem 1.25rem;
`;

const CountrySelect = styled.select`
  display: block;
  width: 100%;
  margin: 0.75rem 0;
  padding: 0.75rem;
  background: #333;
  color: white;
  border: 1px solid #555;
  border-radius: 0.5rem;
  font-family: inherit;
  font-size: 1rem;
`;

const SmallPrint = styled.p`
  color: #888;
  font-size: 0.8125rem;
  line-height: 1.45;
  margin: 0.75rem 0;

  a { color: #aaa; text-decoration: underline; }
`;

const Field = styled.label`
  display: block;
  color: #aaa;
  font-size: 0.8125rem;
  margin: 0.75rem 0;

  input {
    display: block;
    box-sizing: border-box;
    width: 100%;
    margin-top: 0.25rem;
    padding: 0.75rem;
    background: #333;
    color: white;
    border: 1px solid #555;
    border-radius: 0.5rem;
    font-family: inherit;
    font-size: 1rem;
  }
`;

const StartNow = styled.label`
  display: flex;
  align-items: flex-start;
  gap: 0.625rem;
  font-size: 0.875rem;
  line-height: 1.4;
  margin: 0.75rem 0 1rem;
  cursor: pointer;

  input { width: 1.125rem; height: 1.125rem; margin: 0.125rem 0 0; flex-shrink: 0; accent-color: #E85D24; }
`;

const PriceNote = styled.div`
  color: #888;
  font-size: 0.8125rem;
  text-align: center;
  margin-top: -0.25rem;
`;

const Status = styled.div`
  color: ${p => p.$ok ? '#4cd964' : 'inherit'};
  font-size: 1rem;
  font-weight: 600;
  margin-bottom: 0.25rem;
`;

const ServerUrl = styled.div`
  color: #666;
  font-size: 0.8125rem;
  margin-bottom: 0.75rem;
`;

const SpaceInfoSection = styled.div`
  margin-bottom: 1.25rem;
`;

const SpaceInfoLabel = styled.div`
  color: #666;
  font-size: 0.6875rem;
  text-transform: uppercase;
  letter-spacing: 0.03rem;
  margin-top: 0.75rem;
  margin-bottom: 0.25rem;
`;

const SpaceInfoValue = styled.div`
  color: #999;
  font-size: 0.75rem;
  font-family: monospace;
  word-break: break-all;
`;

const SubscriptionBadge = styled.div`
  display: inline-block;
  font-size: 0.75rem;
  padding: 0.125rem 0.5rem;
  border-radius: 0.25rem;
  color: ${p => p.status === 'active' ? '#4cd964' : p.status === 'past_due' ? '#f0ad4e' : '#ff453a'};
  background: ${p => p.status === 'active' ? 'rgba(76,217,100,0.1)' : p.status === 'past_due' ? 'rgba(240,173,78,0.1)' : 'rgba(255,69,58,0.1)'};
`;

const DeviceRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.25rem 0;
`;

const DeviceName = styled.div`
  color: #ccc;
  font-size: 0.8125rem;
`;

const DeviceNameInput = styled.input`
  background: transparent;
  border: none;
  border-bottom: 1px solid #444;
  color: #fff;
  font-size: 0.8125rem;
  padding: 0.125rem 0;
  outline: none;
  width: 8rem;

  &::placeholder {
    color: #666;
  }

  &:focus {
    border-bottom-color: #4cd964;
  }
`;

const DeviceBadge = styled.span`
  color: #4cd964;
  font-size: 0.6875rem;
  background: rgba(76, 217, 100, 0.1);
  padding: 0.125rem 0.375rem;
  border-radius: 0.25rem;
`;

const DeleteDeviceButton = styled.button`
  background: none;
  border: none;
  color: #666;
  font-size: 0.75rem;
  cursor: pointer;
  padding: 0.125rem 0.25rem;
  margin-left: auto;
  &:hover { color: #ff453a; }
`;

const NotificationStatus = styled.div`
  color: #4cd964;
  font-size: 0.875rem;
  text-align: center;
  padding: 0.5rem;
`;

const Subtitle = styled.div`
  color: #888;
  font-size: 0.875rem;
  margin-bottom: 1.25rem;
`;

const QRContainer = styled.div`
  margin: 0 auto 1rem;
  display: flex;
  justify-content: center;
  width: fit-content;
  margin-left: auto;
  margin-right: auto;
  background: #ffffff;
  padding: 1rem;
`;

const ManualCode = styled.div`
  color: #555;
  font-size: 0.625rem;
  word-break: break-all;
  margin-bottom: 1.25rem;
`;

const ScannerContainer = styled.div`
  width: 100%;
  margin-bottom: 1rem;
  border-radius: 0.5rem;
  overflow: hidden;

  & video {
    border-radius: 0.5rem;
  }
`;

const Input = styled.textarea`
  width: 100%;
  background: #2a2a2c;
  border: 1px solid #444;
  border-radius: 0.5rem;
  color: white;
  font-size: 0.8125rem;
  padding: 0.625rem;
  resize: vertical;
  min-height: 3.75rem;
  margin-bottom: 0.75rem;
  outline: none;
  font-family: monospace;

  &::placeholder {
    color: #666;
  }
`;

const UrlInput = styled.input`
  width: 100%;
  box-sizing: border-box;
  background: #2a2a2c;
  border: 1px solid #444;
  border-radius: 0.5rem;
  color: white;
  font-size: 0.8125rem;
  padding: 0.625rem;
  margin-bottom: 0.75rem;
  outline: none;

  &::placeholder {
    color: #666;
  }
`;

const ErrorText = styled.div`
  color: #ff453a;
  font-size: 0.8125rem;
  margin-bottom: 0.75rem;
`;

const Actions = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
`;

const ActionButton = styled.button`
  background: linear-gradient(135deg, #E85D24, #F5C030);
  border: none;
  color: white;
  font-size: 0.9375rem;
  font-weight: 500;
  padding: 0.75rem;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.5rem;
  cursor: pointer;

  &:hover {
    opacity: 0.9;
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
`;

const ActionButtonSecondary = styled(ActionButton)`
  background: #3a3a3c;
`;

const DisconnectButton = styled.button`
  background: none;
  border: none;
  color: #ff453a;
  font-size: 0.8125rem;
  padding: 0.75rem;
  cursor: pointer;
  margin-top: 0.5rem;

  &:hover {
    opacity: 0.8;
  }
`;

const Divider = styled.div`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin: 0.25rem 0;
`;

const DividerLine = styled.div`
  flex: 1;
  height: 1px;
  background: #3a3a3c;
`;

const DividerText = styled.span`
  color: #666;
  font-size: 0.75rem;
`;

const Spinner = styled.span`
  display: inline-flex;
  position: absolute;
  left: 0.75rem;
  @keyframes spin { to { transform: rotate(360deg); } }
  animation: spin 1s linear infinite;
`;
