<script lang="ts">
	import './counter.css';
	import styles from './counter.module.css';
	let { start = 0 }: { start?: number } = $props();
	let count = $state(start);
</script>

<button class={styles.button} onclick={() => count++}>Count {count}</button>
