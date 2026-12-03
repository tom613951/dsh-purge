import { chmodSync, closeSync, constants as fsConstants, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

/**
 * 先建父目录，再写临时文件、fsync、关闭、再 rename。
 * 直接 writeFileSync 覆盖原文件时，写到一半崩溃会留下半截 JSON；读侧又会把解析错
 * 吞成默认值，用户的设置就无声消失了。
 */
export function atomicWriteFileSync(file, text, options = {}) {
  const opts = typeof options === 'string' ? { encoding: options } : (options || {})
  const mode = opts.mode
  if (opts.dirMode !== undefined) mkdirSync(dirname(file), { recursive: true, mode: opts.dirMode })
  else mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0)
  let fd
  try {
    fd = mode !== undefined ? openSync(tmp, flags, mode) : openSync(tmp, flags)
  } catch (err) {
    /* 仅当 O_NOFOLLOW 不被当前系统支持时退回 'wx'（仍保留 O_EXCL 防覆盖）；EEXIST/ELOOP 直接抛出 */
    if (err?.code !== 'EINVAL' && err?.code !== 'ENOTSUP') throw err
    fd = mode !== undefined ? openSync(tmp, 'wx', mode) : openSync(tmp, 'wx')
  }
  try {
    const buf = Buffer.isBuffer(text) || ArrayBuffer.isView(text)
      ? Buffer.from(text.buffer, text.byteOffset, text.byteLength)
      : Buffer.from(String(text ?? ''), opts.encoding || 'utf8')
    let offset = 0
    while (offset < buf.byteLength) {
      offset += writeSync(fd, buf, offset, buf.byteLength - offset)
    }
    try { fsyncSync(fd) } catch { /* 部分文件系统不支持，忽略 */ }
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
  try {
    closeSync(fd)
  } catch { /* ignore */ }
  if (mode !== undefined) {
    try { chmodSync(tmp, mode) } catch { /* ignore */ }
  }
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
}
