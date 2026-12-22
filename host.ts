import type { HostRegistration } from '../application';
import { createChat, listChats, endChat, promptChat, releaseChat, removeChat, resumeChat, settleStart } from './src/host/chats.ts';

export const registration = {
  methods: {
    'create-chat': { call: (context, input: Record<string, unknown>) => createChat(context, input) },
    'prompt-chat': { call: (context, input: Record<string, unknown>) => promptChat(context, input) },
    'resume-chat': { call: (context, input: Record<string, unknown>) => resumeChat(context, input) },
    'settle-start': { call: (context, input: Record<string, unknown>) => settleStart(context, input) },
    'end-chat': { call: (context, input: Record<string, unknown>) => endChat(context, input) },
    'release-chat': { call: (context, input: Record<string, unknown>) => releaseChat(context, input) },
    'remove-chat': { call: (context, input: Record<string, unknown>) => removeChat(context, input) },
    'list-chats': { call: (context) => listChats(context) },
  },
} satisfies HostRegistration;
