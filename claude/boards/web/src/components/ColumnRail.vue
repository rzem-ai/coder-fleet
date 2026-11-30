<script setup lang="ts">
import { computed } from 'vue';
import { look } from '@/columns';
import { laneState } from '@/drag';
import ColumnIcon from './ColumnIcon.vue';

// A column shown as a narrow rail, as the design shows Done: its count and
// name, and a click expands it to a lane. A dragged card drops on it under
// the same column rules as on a lane. `failed` is why its cards did not
// load, which the expanded lane shows in full.
const props = defineProps<{ column: string; count: number; loading?: boolean; failed?: string }>();
const emit = defineEmits<{ open: [] }>();
const state = computed(() => laneState(props.column));
const label = computed(() => (props.failed ? `Show ${props.column}, whose cards couldn't load: ${props.failed}` : `Show ${props.column}, ${props.count} cards`));
</script>

<template>
  <button
    type="button"
    :data-column="column"
    :data-loading="loading ? '' : undefined"
    :aria-busy="!!loading"
    :aria-label="label"
    :title="failed ? label : undefined"
    class="flex cursor-pointer flex-col items-center gap-2.5 rounded-[10px] border py-3.5 transition-opacity"
    :class="[state === 'locked' ? 'opacity-40' : '', state === 'over' ? 'border-cd-accent' : 'border-transparent']"
    :style="{ background: look(column).soft, color: look(column).ink }"
    @click="emit('open')"
  >
    <ColumnIcon :column="column" class="size-4" />
    <span v-if="loading" class="h-2.5 w-3 rounded opacity-25" :style="{ background: look(column).ink }" />
    <span v-else-if="failed && !count" class="font-mono text-xs font-semibold text-cd-upcoming">!</span>
    <span v-else class="font-mono text-xs font-semibold">{{ count }}</span>
    <span class="text-[13px] font-semibold [writing-mode:vertical-rl]">{{ column }}</span>
  </button>
</template>
