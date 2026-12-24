<script setup lang="ts">
import { ref } from 'vue';
const props = defineProps<{ name: string }>();
const greeting = ref(`Hello ${props.name}`);
</script>

<template>
	<p class="greeting">{{ greeting }}</p>
</template>

<style scoped>
.greeting {
	color: green;
}
</style>
