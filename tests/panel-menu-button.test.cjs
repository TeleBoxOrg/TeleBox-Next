'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const {
  applyMenuButton,
  clearMenuButton,
  getMenuButtonState,
  webAppUrl,
} = require('../src/utils/panel/menuButton.ts');

function config(patch = {}) {
  return {
    enabled: true,
    botToken: '123:token',
    publicBaseUrl: 'https://panel.example.com',
    bindHost: '0.0.0.0',
    bindPort: 8787,
    sessionSecret: 'x'.repeat(64),
    admins: [],
    displayName: 'Panel',
    updatedAt: 0,
    tunnelMode: 'off',
    tunnelUrl: '',
    ...patch,
  };
}

function fakeBot(impl = async () => true) {
  const calls = [];
  const bot = {
    telegram: {
      setChatMenuButton(options) {
        calls.push(options);
        return impl(options);
      },
    },
  };
  return { bot, calls };
}

beforeEach(async () => {
  await clearMenuButton(null);
});

test('normalizes the public base URL for both WebApp entry points', () => {
  assert.equal(webAppUrl('  https://panel.example.com///  '), 'https://panel.example.com');
});

test('binds a valid HTTPS WebApp as the default menu button', async () => {
  const { bot, calls } = fakeBot();
  await applyMenuButton(bot, config({ publicBaseUrl: 'https://panel.example.com/' }));

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    menuButton: {
      type: 'web_app',
      text: '打开管理面板',
      web_app: { url: 'https://panel.example.com' },
    },
  });
  assert.deepEqual(getMenuButtonState(), {
    bound: true,
    url: 'https://panel.example.com',
  });
});

test('restores Telegram\'s default menu when the panel is disabled or has no URL', async () => {
  const { bot, calls } = fakeBot();
  await applyMenuButton(bot, config({ enabled: false }));
  await applyMenuButton(bot, config({ publicBaseUrl: '' }));

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { menuButton: { type: 'default' } });
  assert.deepEqual(calls[1], { menuButton: { type: 'default' } });
  assert.deepEqual(getMenuButtonState(), { bound: false, url: '' });
});

test('clears an invalid URL and exposes the validation error', async () => {
  const { bot, calls } = fakeBot();
  await applyMenuButton(bot, config({ publicBaseUrl: 'http://panel.example.com' }));

  assert.deepEqual(calls, [{ menuButton: { type: 'default' } }]);
  const state = getMenuButtonState();
  assert.equal(state.bound, false);
  assert.equal(state.url, '');
  assert.ok(state.error && state.error.includes('https://'), `expected https:// in error: ${state.error}`);
});

test('retains an API failure as observable state instead of claiming success', async () => {
  const { bot } = fakeBot(() => Promise.reject(new Error('Telegram API unavailable')));
  await applyMenuButton(bot, config());

  assert.deepEqual(getMenuButtonState(), {
    bound: false,
    url: '',
    error: 'Telegram API unavailable',
  });
});

test('reports that an enabled panel cannot bind without a running bot', async () => {
  await applyMenuButton(null, config());

  assert.deepEqual(getMenuButtonState(), {
    bound: false,
    url: '',
    error: 'Bot 未运行',
  });
});
