import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AutomationBuilderView from '../AutomationBuilderView.jsx';

vi.mock('../../api.js', () => ({
  api: {
    templates: { list: vi.fn() },
    chatbots: { list: vi.fn(), exportOne: vi.fn() },
    tags: { list: vi.fn() },
    contactFields: { list: vi.fn() },
    whatsappAccounts: { list: vi.fn() },
    users: { list: vi.fn() },
    mediaLibrary: { list: vi.fn(), downloadUrl: vi.fn() },
    savedContacts: vi.fn(),
  },
}));
import { api } from '../../api.js';

beforeEach(() => {
  vi.clearAllMocks();
  api.templates.list.mockResolvedValue([]);
  api.chatbots.list.mockResolvedValue([]);
  api.tags.list.mockResolvedValue([{ id: 't1', name: 'Hot Lead', color: '#dc2626' }]);
  api.contactFields.list.mockResolvedValue([]);
  api.whatsappAccounts.list.mockResolvedValue([]);
  api.users.list.mockResolvedValue([]);
  api.mediaLibrary.list.mockResolvedValue([]);
  api.savedContacts.mockResolvedValue([]);
});

describe('AutomationBuilderView save persistence', () => {
  it('saves keyword -> message -> Add Tag flow and keeps the Add Tag node on canvas', async () => {
    const user = userEvent.setup();
    const initialConfig = {
      nodes: [
        { id: 'n1', type: 'trigger', x: 0, y: 0, title: 'Trigger: PRICE keyword', triggerKind: 'keyword', keyword: 'PRICE', matchType: 'exact' },
        { id: 'n2', type: 'message', x: 0, y: 180, title: 'Send Reply', messageMode: 'direct', directType: 'text', directData: { body: 'Hi!' } },
      ],
      edges: [{ from: 'n1', to: 'n2' }],
    };

    const onSave = vi.fn().mockImplementation(async ({ config }) => ({
      id: 7,
      config,
    }));

    render(
      <AutomationBuilderView
        automation={{ id: 7, name: 'Test Flow', status: 'draft', config: initialConfig }}
        onBack={vi.fn()}
        onSave={onSave}
        onToggleStatus={vi.fn()}
      />
    );

    await user.click(await screen.findByText('Add Tag'));
    await user.click(screen.getByTitle('Save changes'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.config.nodes.some(n => n.type === 'action' && n.actions?.[0]?.kind === 'Add Tag')).toBe(true);
    await waitFor(() => expect(screen.getByTitle('No unsaved changes')).toBeInTheDocument());
  });

  it('syncs canvas state if server strips unsupported nodes on save', async () => {
    const user = userEvent.setup();
    const initialConfig = {
      nodes: [
        { id: 'n1', type: 'trigger', x: 0, y: 0, triggerKind: 'keyword', keyword: 'PRICE', matchType: 'exact' },
        { id: 'n2', type: 'message', x: 0, y: 180, messageMode: 'direct', directType: 'text', directData: { body: 'Hi!' } },
        { id: 'n3', type: 'handoff', x: 0, y: 360, title: 'Legacy Handoff' },
      ],
      edges: [
        { from: 'n1', to: 'n2' },
        { from: 'n2', to: 'n3' },
      ],
    };

    const onSave = vi.fn().mockResolvedValue({
      id: 7,
      config: {
        nodes: initialConfig.nodes.slice(0, 2),
        edges: [{ from: 'n1', to: 'n2' }],
      },
    });

    render(
      <AutomationBuilderView
        automation={{ id: 7, name: 'Test Flow', status: 'draft', config: initialConfig }}
        onBack={vi.fn()}
        onSave={onSave}
        onToggleStatus={vi.fn()}
      />
    );

    await user.click(await screen.findByText('Add Tag'));
    await user.click(screen.getByTitle('Save changes'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.queryByText('Legacy Handoff')).not.toBeInTheDocument();
    });
  });
});
