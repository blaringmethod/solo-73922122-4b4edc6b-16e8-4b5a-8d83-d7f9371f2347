import { defineConfig } from 'vitest/config';

// 校样页：纯前端静态站点，构建产物由 nginx（Docker Compose）或 vite preview 托管。
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 1200,
  },
  worker: {
    format: 'es',
  },
  test: {
    environment: 'node',
    // 使用 worker_threads 池：部分受限容器禁止向 fork 子进程发信号（kill EACCES），
    // threads 池的 terminate 不经过 kill(2)，收尾更稳健。
    pool: 'threads',
    include: ['src/**/*.test.ts'],
  },
});
