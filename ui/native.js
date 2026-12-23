'use strict';
// 桌面版：用與瀏覽器 File System Access API 相同的介面包裝原生檔案存取，
// 讓 app.js 不必區分網頁版與桌面版。在瀏覽器中 window.desktop 不存在，native 為 null。
const native = (() => {
  const api = window.desktop;
  if (!api) return null;

  const unwrap = async (promise) => {
    const r = await promise;
    if (r.error) throw Object.assign(new Error(r.message), { name: r.error });
    return r.value;
  };
  const picked = (p) => { if (!p) throw new DOMException('已取消', 'AbortError'); return p; };
  const TYPES = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };

  class Entry {
    constructor(path) { this.path = path; this.name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path; }
    async queryPermission() { return 'granted'; }
    async requestPermission() { return 'granted'; }
    async isSameEntry(other) { return this.kind === other.kind && this.path.toLowerCase() === other.path.toLowerCase(); }
  }
  class NativeFile extends Entry {
    kind = 'file';
    async getFile() {
      const { data, modified } = await unwrap(api.read(this.path));
      return new File([data], this.name, { lastModified: modified, type: TYPES[this.name.split('.').at(-1).toLowerCase()] ?? '' });
    }
    async createWritable() {
      let text = '';
      return { write: async (s) => { text += s; }, close: () => unwrap(api.write(this.path, text)) };
    }
    async sibling(relative, root) { return new NativeFile(await unwrap(api.resolve(this.path, relative, root?.path))); }
  }
  class NativeFolder extends Entry {
    kind = 'directory';
    async *values() {
      for (const e of await unwrap(api.list(this.path))) yield e.folder ? new NativeFolder(e.path) : new NativeFile(e.path);
    }
  }

  window.showOpenFilePicker = async () => [new NativeFile(picked(await unwrap(api.pickOpen())))];
  window.showSaveFilePicker = async ({ suggestedName }) => new NativeFile(picked(await unwrap(api.pickSave(suggestedName))));
  window.showDirectoryPicker = async () => new NativeFolder(picked(await unwrap(api.pickFolder())));

  // IndexedDB 只能存純資料，所以存路徑、讀出時再還原
  const pack = (v) => (Array.isArray(v) ? v.map(pack) : v instanceof Entry ? { kind: v.kind, path: v.path } : v);
  const unpack = (v) => (Array.isArray(v) ? v.map(unpack) : v?.path ? new (v.kind === 'file' ? NativeFile : NativeFolder)(v.path) : v);

  return {
    pack, unpack,
    isMac: api.platform === 'darwin',
    async fromDrop(file) {
      const path = api.pathOf(file);
      return (await unwrap(api.isFolder(path))) ? new NativeFolder(path) : new NativeFile(path);
    },
    async takeOpened() { const p = await unwrap(api.takeOpened()); return p ? new NativeFile(p) : null; },
    onOpened: api.onOpened,
    onClosing: api.onClosing,
    setDirty: api.setDirty,
    closeNow: api.closeNow,
    find: api.findOpen,
    exportPdf: (name) => unwrap(api.exportPdf(name)),
  };
})();
