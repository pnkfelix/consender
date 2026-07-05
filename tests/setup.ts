// Test environment shims. The op/history layer is DOM-free except that
// persist()/loadOrInit() read and write localStorage, so give the node
// environment an in-memory Storage. Reset between tests.

import { beforeEach } from "vitest";

const backing = new Map<string, string>();

const localStorageStub: Storage = {
  getItem: (key: string) => backing.get(key) ?? null,
  setItem: (key: string, value: string) => {
    backing.set(key, String(value));
  },
  removeItem: (key: string) => {
    backing.delete(key);
  },
  clear: () => {
    backing.clear();
  },
  key: (index: number) => [...backing.keys()][index] ?? null,
  get length() {
    return backing.size;
  },
};

(globalThis as { localStorage?: Storage }).localStorage = localStorageStub;

beforeEach(() => {
  backing.clear();
});
