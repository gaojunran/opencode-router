import { connectHost } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountEmpty,
  mountList,
  type BannerHandle,
  type ListHandle,
} from '@openchamber/sdk/ui';
import type { BindingSummary, BindingsPayload } from '../../shared/types.ts';

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('missing #root');

const style = document.createElement('style');
style.textContent = `
  #root { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
  .router-panel { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; min-height: 0; flex: 1 1 auto; }
  .router-panel-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .router-panel-title { font-size: 0.875rem; font-weight: 600; color: var(--foreground, inherit); }
  .router-panel-content { display: flex; flex-direction: column; gap: 8px; min-height: 0; }
  .router-panel-content .oc-sdk-list { padding: 0; }
  .router-panel-content .oc-sdk-row-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;
document.head.append(style);

const panel = document.createElement('div');
panel.className = 'router-panel';
const header = document.createElement('div');
header.className = 'router-panel-header';
const title = document.createElement('div');
title.className = 'router-panel-title';
title.textContent = 'Router sessions';
const refreshSlot = document.createElement('div');
header.append(title, refreshSlot);

const bannerSlot = document.createElement('div');
const contentSlot = document.createElement('div');
contentSlot.className = 'router-panel-content';
panel.append(header, bannerSlot, contentSlot);
root.append(panel);

const refresh = mountButton(refreshSlot, {
  label: 'Refresh',
  variant: 'ghost',
  size: 'xs',
  onClick: () => void load(),
});

let banner: BannerHandle | null = null;
let list: ListHandle | null = null;
let empty: ReturnType<typeof mountEmpty> | null = null;
let bindings: BindingSummary[] = [];
let loading = false;
let requestToken = 0;
let started = false;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const clearContent = (): void => {
  list?.dispose();
  list = null;
  empty?.dispose();
  empty = null;
};

const setBanner = (tone: 'info' | 'success' | 'warning' | 'error', titleText: string, body?: string): void => {
  if (!banner) {
    banner = mountBanner(bannerSlot, { tone, title: titleText, body });
    return;
  }
  banner.update({ tone, title: titleText, body });
};

const clearBanner = (): void => {
  banner?.dispose();
  banner = null;
};

const openRouterSession = async (bindingId: string): Promise<void> => {
  const binding = bindings.find((item) => item.id === bindingId);
  if (!binding) return;
  try {
    await host.openSession(binding.routerSessionId);
  } catch (error) {
    await host.toast({ kind: 'error', message: `Could not open router session: ${errorText(error)}` });
  }
};

const renderBindings = (): void => {
  clearContent();
  if (bindings.length === 0) {
    empty = mountEmpty(contentSlot, {
      title: 'No router sessions yet',
      body: 'Bind a group chat to a session with the OpenCode Router plugin, then refresh this panel.',
      action: { label: 'Refresh', onClick: () => void load() },
    });
    return;
  }
  list = mountList(contentSlot, {
    ariaLabel: 'Router sessions',
    items: bindings.map((binding) => ({
      id: binding.id,
      title: binding.chatTitle || binding.chatId,
      subtitle: `${binding.channel} · ${binding.directory || 'unknown directory'}`,
      meta: binding.activeTaskCount > 0
        ? `${binding.activeTaskCount} active`
        : binding.pendingOutboxCount > 0
          ? `${binding.pendingOutboxCount} pending`
          : undefined,
      badge: binding.activeTaskCount > 0 ? { label: 'active', tone: 'info' } : undefined,
    })),
    onSelect: (id) => void openRouterSession(id),
  });
};

const load = async (): Promise<void> => {
  if (loading) return;
  loading = true;
  refresh.update({ loading: true });
  const token = ++requestToken;
  try {
    const result = await host.serviceRequest({ method: 'GET', path: '/bindings' });
    if (token !== requestToken) return;
    let payload: BindingsPayload | null = null;
    try {
      payload = JSON.parse(result.body) as BindingsPayload;
    } catch {
      payload = null;
    }
    if (result.status !== 200 || !payload) {
      clearBanner();
      setBanner('error', 'Router service unavailable', `Service answered HTTP ${result.status}.`);
      return;
    }
    if (!payload.schema.compatible) {
      clearBanner();
      setBanner('error', 'Router database schema mismatch', `Database schema ${payload.schema.dbVersion ?? 'unknown'} does not match plugin schema ${payload.schema.supportedVersion}.`);
      clearContent();
      bindings = [];
      return;
    }
    if (!payload.ready && payload.reason !== 'database-missing') {
      clearBanner();
      setBanner('warning', 'Router database unavailable', payload.reason || 'The router plugin has not created its database yet.');
      clearContent();
      bindings = [];
      return;
    }
    clearBanner();
    bindings = payload.bindings;
    renderBindings();
  } catch (error) {
    if (token !== requestToken) return;
    clearBanner();
    setBanner('error', 'Router service unavailable', errorText(error));
  } finally {
    if (token === requestToken) {
      loading = false;
      refresh.update({ loading: false });
    }
  }
};

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  if (started) return;
  started = true;
  void load();
});

host.onDirectory(() => {
  if (started) void load();
});

window.addEventListener('beforeunload', () => {
  list?.dispose();
  empty?.dispose();
  banner?.dispose();
  refresh.dispose();
  host.dispose();
});
