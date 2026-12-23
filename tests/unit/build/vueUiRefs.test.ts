import { expect, test } from 'bun:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { vueUiRefs } from '../../../src/build/vueUiRefs';

const describeRefs = (names: string) => {
	const { descriptor } =
		parse(`<script setup lang="ts" hmr-preserve="${names}">
 import {ref,computed} from 'vue';
 const selected=ref(''),activeTab=ref('overview'),filter=ref(false),page=ref(1);
 const draft=ref<string>(''),query=ref(location.search);
 const data=ref({}),index=computed(()=>page.value),busy=ref(false),confirmed=ref(false),accessToken=ref('');
 </script>`);

	return vueUiRefs(compileScript(descriptor, { id: 'test' }));
};

test('Vue HMR includes local UI defaults and explicitly named draft refs only', () => {
	expect(describeRefs('draft data index busy confirmed accessToken')).toEqual(
		{
			activeTab: 'overview',
			draft: '',
			filter: false,
			page: 1,
			selected: ''
		}
	);
	expect(describeRefs('')).not.toHaveProperty('draft');
	expect(describeRefs('false')).toEqual({});
});
