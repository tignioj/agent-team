import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { databasePath, ensurePrivateFile } from './database-path.js';

// Only the service entry point imports this module. Take an OS-backed lock on
// a separate, stable inode before opening the application DB or running any
// migrations. Never delete a stale lock file: the OS releases it on exit,
// including SIGKILL. The index worker and online backups use the main DB only.
function lockService(path) {
  const canonical = realpathSync(path);
  const file = canonical + '.service-lock.sqlite';
  const main = lstatSync(canonical);
  if (!main.isFile() || main.nlink !== 1) throw new Error('服务数据库必须是没有硬链接的普通文件');
  ensurePrivateFile(file);
  const sidecar = lstatSync(file);
  if (!sidecar.isFile() || sidecar.nlink !== 1) throw new Error('服务锁文件异常，请检查数据库目录');
  const lock = new DatabaseSync(file);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) {
      throw new Error('同一数据库已有服务实例运行，请先停止原实例或更换 DB_PATH');
    }
    throw error;
  }
  process.once('exit', () => lock.close());
}

if (databasePath !== ':memory:') lockService(databasePath);
