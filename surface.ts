import type { SurfaceRegistration } from '../application';
import { listChatChoices, listSessionChoices, newChat, openApproval, openChat, promptChat, releaseChat, startChat } from './src/actions.ts';
import { mountChat } from './src/view/app.ts';
import { mountFile } from './src/view/file.ts';

export const registration = {
  panels: {
    chats: { mount: (context) => mountChat(context, 'list') },
    chat: { mount: (context) => mountChat(context, 'conversation') },
    'chat-compact': { mount: (context) => mountChat(context, 'compact') },
    file: { mount: (context) => mountFile(context) },
  },
  actions: {
    'new-chat': { run: (context) => newChat(context) },
    'start-chat': { run: (context, input) => startChat(context, input) },
    'open-chat': { run: (context, input) => openChat(context, input) },
    'prompt-chat': { run: (context, input) => promptChat(context, input) },
    'release-chat': { run: (context, input) => releaseChat(context, input) },
    'open-approval': { run: (context) => openApproval(context) },
  },
  optionSources: {
    chats: { list: (context) => listChatChoices(context) },
    sessions: { list: (context) => listSessionChoices(context) },
  },
} satisfies SurfaceRegistration;
