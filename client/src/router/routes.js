// router/routes.js
import { createRouter, createWebHistory } from 'vue-router';
import MainView from '../components/MainView.vue';
import Login from '../components/AppLogin.vue';
import AccessDenied from '../components/AccessDenied.vue';
import store from '@/store';
import logger from '../store/modules/logger';

// ─── Feature-флаги сборки ─────────────────────────────────────────────────
// function isFeatureEnabled(envKey) {
//   return process.env[envKey] !== 'false';
// }

// const featureRoutes = [
//   ...(isFeatureEnabled('VUE_APP_FEATURE_CONFIGURATION') ? [{
//     path: '/configuration',
//     name: 'Configuration',
//     component: () => import('../ConFiguration.vue'),
//     meta: { public: true },
//   }] : []),
// ];

const routes = [
  // ── Главный экран: MainView (shell) + вложенные дочерние ───────────────
  {
    path: '/',
    component: MainView,
    meta: { requiresAuth: true, requiredLevel: 1 },
    children: [
      {
        path: '',
        name: 'Home',
        component: () => import('@/components/MainBody.vue'),
      },
      {
        path: 'settings/:settingsType',
        name: 'DashboardSettings',
        component: () => import('@/components/MainBodySettings.vue'),
        meta: { requiresAuth: true, requiredLevel: 2 },
        props: (route) => ({ setting_Type: route.params.settingsType }),
      },
      {
        path: 'scenarios',
        name: 'Scenarios',
        component: () => import('@/components/ScenarioList.vue'),
        // Заголовок переключает «Сценарии ↔ Режимы» (как вкладки главного экрана)
        meta: { requiresAuth: true, requiredLevel: 2, title: 'Сценарии', switchTo: 'Modes' },
      },
      {
        // Режимы работы объекта: видят все (уровень 1 — без переключения и без списка сценариев)
        path: 'modes',
        name: 'Modes',
        component: () => import('@/components/ModeList.vue'),
        meta: { requiresAuth: true, requiredLevel: 1, title: 'Режимы', switchTo: 'Scenarios' },
      },
      {
        path: 'scenarios/new',
        name: 'ScenarioNew',
        component: () => import('@/components/ScenarioEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 2, title: 'Сценарии' },
        props: (route) => ({ template: String(route.query.template || 'empty') }),
      },
      {
        path: 'scenarios/:id',
        name: 'ScenarioEditor',
        component: () => import('@/components/ScenarioEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 2, title: 'Сценарии' },
        props: (route) => ({ scenarioId: String(route.params.id) }),
      },
      {
        // Регуляторы: поддержание параметра по уставке (выполняет сервер, docs/regulators.md).
        // Список и состояние видны с уровня 2, создание и правка — с 3
        path: 'regulators',
        name: 'Regulators',
        component: () => import('@/components/RegulatorList.vue'),
        meta: { requiresAuth: true, requiredLevel: 2, title: 'Регулирование' },
      },
      {
        path: 'regulators/new',
        name: 'RegulatorNew',
        component: () => import('@/components/RegulatorEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Регулирование' },
        props: (route) => ({ template: String(route.query.template || 'empty') }),
      },
      {
        path: 'regulators/:id',
        name: 'RegulatorEditor',
        component: () => import('@/components/RegulatorEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Регулирование' },
        props: (route) => ({ regulatorId: String(route.params.id) }),
      },
      {
        // Устройства объекта: devices.json Node-RED (правки уходят в Node-RED через сервер)
        path: 'devices',
        name: 'Devices',
        component: () => import('@/components/DeviceList.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Устройства' },
      },
      {
        // Поиск новых устройств (zigbee2mqtt и незнакомые топики MQTT) — черновик для редактора
        path: 'devices/scan',
        name: 'DeviceScan',
        component: () => import('@/components/DeviceScan.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Устройства' },
      },
      {
        path: 'devices/new',
        name: 'DeviceNew',
        component: () => import('@/components/DeviceEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Устройства' },
      },
      {
        path: 'devices/:id',
        name: 'DeviceEditor',
        component: () => import('@/components/DeviceEditor.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Устройства' },
        props: (route) => ({ deviceId: String(route.params.id) }),
      },
      {
        // ИК-коды передатчика: обучение с пульта, проверка, удаление (коды хранит Node-RED)
        path: 'devices/:id/ir',
        name: 'DeviceIr',
        component: () => import('@/components/DeviceIr.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Устройства' },
        props: (route) => ({ deviceId: String(route.params.id) }),
      },
      {
        // Пользователи своего объекта: уровень, блокировка, сброс пароля, удаление, новый пользователь
        path: 'users',
        name: 'Users',
        component: () => import('@/components/UserList.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Пользователи' },
      },
      {
        // Что видно в меню Telegram-бота (комнаты, параметры, камеры); уведомления от этого не зависят
        path: 'telegram',
        name: 'TelegramMenu',
        component: () => import('@/components/TelegramMenu.vue'),
        meta: { requiresAuth: true, requiredLevel: 3, title: 'Telegram-бот' },
      },
      {
        // Статистика: графики и события (только при STATISTICS_ENABLED=true на сервере; иначе экран
        // скажет, что выключена). Смотреть — уровень 1, что записывать — уровень 2 (docs/statistics.md)
        path: 'statistics',
        name: 'Statistics',
        component: () => import('@/components/StatisticsScreen.vue'),
        meta: { requiresAuth: true, requiredLevel: 1, title: 'Статистика' },
      },
      {
        // Журнал оповещений Node-RED и служб сервера
        path: 'messages',
        name: 'Messages',
        component: () => import('@/components/MessageLog.vue'),
        meta: { requiresAuth: true, requiredLevel: 1, title: 'Сообщения' },
      },
      {
        // Профиль: своя учётная запись, объект (dID), подключение — каждому вошедшему (пункт меню виден всем)
        path: 'profile',
        name: 'AppProfile',
        component: () => import('@/components/AppProfile.vue'),
        meta: { requiresAuth: true, requiredLevel: 1, title: 'Профиль' },
      },
      {
        // Настройки этого браузера (тема, режим устройства) и версия — каждому вошедшему (пункт меню виден всем)
        path: 'preferences',
        name: 'AppSettings',
        component: () => import('@/components/AppSettings.vue'),
        meta: { requiresAuth: true, requiredLevel: 1, title: 'Настройки' },
      },
    ],
  },

  // ── Feature-управляемые разделы ────────────────────────────────────────
  // ...featureRoutes,

  // ── Аутентификация ─────────────────────────────────────────────────────
  {
    path: '/login',
    name: 'Login',
    component: Login,
    meta: { public: true },
  },
  {
    // Смена своего пароля; при временном пароле гард не пускает никуда, кроме неё
    path: '/change-password',
    name: 'ChangePassword',
    component: () => import('@/components/ChangePassword.vue'),
    meta: { requiresAuth: true, requiredLevel: 1 },
  },
  {
    path: '/access-denied',
    name: 'AccessDenied',
    component: AccessDenied,
  },

  // ── Fallback ───────────────────────────────────────────────────────────
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

export const routesArray = routes;

// ─── Navigation guard ─────────────────────────────────────────────────────
export const navigationGuard = (to, from, next) => {
  const isAuthenticated = !!store.getters.isAuthenticated;
  const userLevel       = store.getters.level || 0;

  logger.dev('[GUARD]', { to: to.path, isAuthenticated, userLevel, meta: to.meta });

  // 1. Публичные маршруты.
  //    Уже авторизованному нет смысла показывать форму логина.
  const isPublic = to.matched.some(r => r.meta.public);
  if (isPublic) {
    if (to.name === 'Login' && isAuthenticated) {
      return next('/');
    }
    return next();
  }

  // 2. Требуется ли авторизация (по всем matched-записям).
  const requiresAuth = to.matched.some(r => r.meta.requiresAuth);
  if (!requiresAuth) return next();

  if (!isAuthenticated) {
    localStorage.setItem('redirectPath', to.fullPath);
    return next('/login');
  }

  // Временный пароль: пока не сменён — только страница смены пароля (куда шёл — запомним)
  if (store.getters['auth/mustChangePassword'] && to.name !== 'ChangePassword') {
    if (to.fullPath !== '/') localStorage.setItem('redirectPath', to.fullPath);
    return next('/change-password');
  }

  // 3. Уровень доступа — максимальное требование из всех matched.
  const requiredLevel = Math.max(
    0,
    ...to.matched.map(r => r.meta.requiredLevel || 0),
  );
  if (requiredLevel && userLevel < requiredLevel) {
    return next('/access-denied');
  }

  return next();
};

const router = createRouter({
  history: createWebHistory('/app/'),
  routes,
});

router.beforeEach(navigationGuard);

export default router;