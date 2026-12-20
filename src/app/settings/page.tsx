import React from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError } from '@/modules/identity/types';
import { SettingsHubClient } from '@/components/settings/settings-hub-client';

export const metadata = {
  title: 'الإعدادات — ديوان',
};

export default async function SettingsPage() {
  let actor;
  try {
    actor = await requireActor();
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/settings');
    }
    throw error;
  }

  return <SettingsHubClient role={actor.role} actorName={actor.name} />;
}