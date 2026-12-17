/**
 * 统一的插件状态根目录：所有引擎的状态都落在这里。
 * 隔离于日常浏览器，卸载插件不会删数据。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
export const STATE_ROOT = join(DSH_HOME, 'video-lens')
export const COOKIE_FILE = join(STATE_ROOT, 'cookies.txt')
export const TTWID_FILE = join(STATE_ROOT, 'ttwid.json')
export const PROFILE_DIR = join(STATE_ROOT, 'browser-profile')
