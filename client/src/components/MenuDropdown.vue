<!-- components/MenuDropdown.vue -->
<!-- Выпадающее меню (☰). Пункт: { label, action, icon?, badge?, danger? } или { divider: true }.
     icon — ключ из utils/menuIcons.js (по умолчанию action), badge — число в оранжевом значке,
     danger — красный пункт (Выйти). -->
<template>
  <Teleport to="body">
    <div v-if="visibleDropdown" class="menu-dropdown-overlay" @click.self="close">
      <div class="menu-dropdown" :style="positionStyle" role="menu">
        <template v-for="(item, idx) in items" :key="idx">
          <hr v-if="item.divider" class="menu-dropdown-divider" />
          <button
            v-else
            type="button"
            role="menuitem"
            class="menu-dropdown-item"
            :class="{ 'is-danger': item.danger }"
            data-test="menu-item"
            @click="selectItem(item)"
          >
            <svg
              v-if="iconOf(item)"
              class="menu-dropdown-icon"
              viewBox="0 0 24 24"
              aria-hidden="true"
            ><path v-for="(d, i) in iconOf(item)" :key="i" :d="d" /></svg>
            <span v-else class="menu-dropdown-icon" aria-hidden="true"></span>
            <span class="menu-dropdown-label">{{ item.label }}</span>
            <span v-if="item.badge" class="menu-dropdown-badge" data-test="menu-badge">{{ item.badge }}</span>
          </button>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script>
import { menuIcon } from '@/utils/menuIcons.js';

export default {
  name: 'MenuDropdown',
  props: {
    visibleDropdown: {
      type: Boolean,
      default: false
    },
    items: {
      type: Array,
      default: () => []
    },
    anchorElement: {
      type: Object,
      default: null
    }
  },
  emits: ['close', 'select'],
  computed: {
    positionStyle() {
      if (!this.anchorElement) return { top: '30px', right: '10px' };
      const rect = this.anchorElement.getBoundingClientRect();
      return {
        top: `${rect.bottom + window.scrollY + 5}px`,
        right: `${window.innerWidth - rect.right + window.scrollX}px`
      };
    }
  },
  mounted() {
    document.addEventListener('click', this.handleOutsideClick);
  },
  beforeUnmount() {
    document.removeEventListener('click', this.handleOutsideClick);
  },
  methods: {
    iconOf(item) {
      return menuIcon(item);
    },
    handleOutsideClick(event) {
      if (!this.visibleDropdown) return;
      // Не закрывать, если клик был по кнопке, вызвавшей меню
      if (this.anchorElement && this.anchorElement.contains(event.target)) {
        return;
      }
      // Если меню смонтировано, и клик не внутри него
      if (this.$el && !this.$el.contains(event.target)) {
        this.close();
      }
    },
    close() {
      this.$emit('close');
    },
    selectItem(item) {
      this.$emit('select', item);
      this.close();
    }
  }
};
</script>
