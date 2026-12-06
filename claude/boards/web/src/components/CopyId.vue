<script setup lang="ts">
import { CheckIcon, CopyIcon } from '@lucide/vue';
import { onBeforeUnmount, ref } from 'vue';
import { Button } from '@/components/ui/button';
import { copyText } from '@/copy';

// A small button beside a card id that puts the id alone on the clipboard and
// shows a tick for a moment. Its press stays with it: on a tile it neither
// opens the card nor starts a drag, and beside a link it follows nothing.
const props = defineProps<{ id: string }>();

const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

async function copy() {
  if (!(await copyText(props.id))) return;
  copied.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => {
    copied.value = false;
  }, 1500);
}

onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <Button
    type="button"
    variant="ghost"
    size="icon-xs"
    class="size-5 text-cd-ink-muted"
    :aria-label="`Copy ${id}`"
    :title="`Copy ${id}`"
    :data-copied="copied || undefined"
    @pointerdown.stop
    @click.stop.prevent="copy"
  >
    <CheckIcon v-if="copied" />
    <CopyIcon v-else />
  </Button>
</template>
