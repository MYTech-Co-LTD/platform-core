import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { platformStorageFromEnv } from '@platform/sdk'
import {
  UPLOAD_URL_TTL_SECONDS,
  ZosStorage,
  objectKeyFor,
  sanitizeOrgSegment,
} from './storage'
import type { TenantStorageConfig } from '@platform/sdk'

const FULL_ENV = {
  AFTERSALES_ZOS_ENDPOINT: 'zos.xinan1.ctyun.cn',
  AFTERSALES_ZOS_REGION: 'xinan1',
  AFTERSALES_ZOS_BUCKET: 'aftersales-test',
  AFTERSALES_ZOS_ACCESS_KEY: 'AKIATEST',
  AFTERSALES_ZOS_SECRET: 'secret-test',
}

describe('与 @platform/sdk 的解析连线（本模块不再自持实现）', () => {
  // 步 4 起 `normalizeEndpoint` / env 解析**只有一份实现**（`packages/platform-sdk/src/storage.ts`，
  // 其单测在 T1 已写）。本模块**不留同名单测**——那是第二份事实源。
  // 这里只留一条**连线断言**：证明模块经 SDK 取配置时，补协议那一步仍然发生。
  it('platformStorageFromEnv：裸域名补 https://、去尾斜杠（模块侧不再自己实现）', () => {
    const cfg = platformStorageFromEnv({ ...FULL_ENV, AFTERSALES_ZOS_ENDPOINT: '  zos.xinan1.ctyun.cn/  ' })
    expect(cfg?.endpoint).toBe('https://zos.xinan1.ctyun.cn')
    expect(cfg).toEqual({
      kind: 's3',
      endpoint: 'https://zos.xinan1.ctyun.cn',
      region: 'xinan1',
      bucket: 'aftersales-test',
      accessKeyId: 'AKIATEST',
      secretAccessKey: 'secret-test',
    })
  })

  it('五键缺任一 ⇒ null（= 没有平台默认 ⇒ 宿主不注入）', () => {
    expect(platformStorageFromEnv({})).toBeNull()
    expect(platformStorageFromEnv({ ...FULL_ENV, AFTERSALES_ZOS_BUCKET: '' })).toBeNull()
  })
})

describe('sanitizeOrgSegment —— spec §2.3「key 不用裸 = 等需编码字符」', () => {
  it('保留 [A-Za-z0-9._-]，其余一律换 _', () => {
    expect(sanitizeOrgSegment('acme')).toBe('acme')
    expect(sanitizeOrgSegment('acme/山海=1')).toBe('acme____1')
  })
})

describe('objectKeyFor —— 形状 aftersales/{org}/{ticket_ref}/{uuid}', () => {
  it('三段拼齐，ticket_ref 放的是【客户端幂等键】而非库内主键（spec §2.3）', () => {
    expect(objectKeyFor('acme', 'req-1', '11111111-2222-3333-4444-555555555555')).toBe(
      'aftersales/acme/req-1/11111111-2222-3333-4444-555555555555',
    )
  })

  it('org 与幂等键都过净化，key 里不出现裸 / 与 =', () => {
    expect(objectKeyFor('a/b=c', 'x/y=z', 'u')).toBe('aftersales/a_b_c/x_y_z/u')
  })

  it('不传 uuid 时自动生成，且两次不同（避免同名单覆盖）', () => {
    const a = objectKeyFor('acme', 'req-1')
    const b = objectKeyFor('acme', 'req-1')
    expect(a).not.toBe(b)
    expect(a.startsWith('aftersales/acme/req-1/')).toBe(true)
  })
})

describe('预签名（纯离线计算：本测试【不需要】真凭证、不联网）', () => {
  const config: TenantStorageConfig = {
    kind: 's3',
    endpoint: 'https://zos.xinan1.ctyun.cn',
    region: 'xinan1',
    bucket: 'aftersales-test',
    accessKeyId: 'AKIATEST',
    secretAccessKey: 'secret-test',
  }
  const storage = new ZosStorage(config)

  it('presignPut：path-style（bucket 在【路径】里）+ SigV4 签名 + 短 TTL', async () => {
    const url = new URL(await storage.presignPut('aftersales/acme/req-1/u1', 'image/jpeg'))
    expect(url.protocol).toBe('https:')
    expect(url.host).toBe('zos.xinan1.ctyun.cn')
    // ← 这条是 path-style 的证明。若 forcePathStyle 丢了，pathname 会变成
    //   /aftersales/acme/req-1/u1（bucket 跑到 host 前缀去）——ZOS 实测必须 path-style。
    expect(url.pathname).toBe('/aftersales-test/aftersales/acme/req-1/u1')
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(UPLOAD_URL_TTL_SECONDS))
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    // 凭证范围形如 AKIATEST/<date>/xinan1/s3/aws4_request
    expect(url.searchParams.get('X-Amz-Credential')).toContain('AKIATEST/')
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/xinan1/')
  })

  it('presignGet：同样 path-style，TTL 独立可配', async () => {
    const url = new URL(await storage.presignGet('aftersales/acme/req-1/u1', 60))
    expect(url.pathname).toBe('/aftersales-test/aftersales/acme/req-1/u1')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60')
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('presignGet：可选 responseContentDisposition 进签名（下载文件名由服务端定）；不传则不带该参数', async () => {
    const disposition = 'attachment; filename="attachment-7.mp4"'
    const withCd = new URL(await storage.presignGet('k', 60, { responseContentDisposition: disposition }))
    expect(withCd.searchParams.get('response-content-disposition')).toBe(disposition)
    const plain = new URL(await storage.presignGet('k', 60))
    expect(plain.searchParams.get('response-content-disposition')).toBeNull()
    expect(withCd.searchParams.get('X-Amz-Signature')).not.toBe(plain.searchParams.get('X-Amz-Signature'))
  })

  it('同一 key 的 GET 与 PUT 签名不同（方法进了签名）', async () => {
    const put = await storage.presignPut('k', 'image/jpeg')
    const get = await storage.presignGet('k')
    expect(new URL(put).searchParams.get('X-Amz-Signature')).not.toBe(
      new URL(get).searchParams.get('X-Amz-Signature'),
    )
  })
})

describe('deleteObject —— GC 的对象删除（spec §5 #12）', () => {
  it('对配置的桶发 DeleteObjectCommand（命令形状断言，不发网络）', async () => {
    const sends: unknown[] = []
    const fakeClient = {
      send: async (cmd: unknown) => { sends.push(cmd); return { $metadata: { httpStatusCode: 204 } } },
    } as unknown as S3Client
    const cfg = platformStorageFromEnv(FULL_ENV)!
    const s = new ZosStorage(cfg, fakeClient)
    await s.deleteObject('aftersales/acme/req-1/u')
    expect(sends).toHaveLength(1)
    const cmd = sends[0] as { input: { Bucket: string; Key: string } }
    expect(cmd.input.Bucket).toBe('aftersales-test')
    expect(cmd.input.Key).toBe('aftersales/acme/req-1/u')
  })
})

describe('预览版文件流转（#3324）：downloadToFile / putFile', () => {
  const config: TenantStorageConfig = {
    kind: 's3', endpoint: 'https://zos.xinan1.ctyun.cn', region: 'xinan1',
    bucket: 'aftersales-test', accessKeyId: 'AKIATEST', secretAccessKey: 'secret-test',
  }

  it('downloadToFile：把 GetObject 的响应流写到本地文件', async () => {
    const sends: unknown[] = []
    const fakeClient = {
      send: async (cmd: unknown) => {
        sends.push(cmd)
        return { Body: Readable.from([Buffer.from('abc'), Buffer.from('def')]) }
      },
    } as unknown as S3Client
    const storage = new ZosStorage(config, fakeClient)
    const dir = mkdtempSync(path.join(tmpdir(), 'aftersales-storage-'))
    try {
      const dest = path.join(dir, 'src')
      await storage.downloadToFile('aftersales/acme/req/u', dest)
      expect(readFileSync(dest, 'utf8')).toBe('abcdef')
      expect((sends[0] as { input: { Bucket: string; Key: string } }).input)
        .toMatchObject({ Bucket: 'aftersales-test', Key: 'aftersales/acme/req/u' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('putFile：PutObject 带 ContentType/ContentLength 流式上传，并用 HeadObject 校验字节数一致', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aftersales-storage-'))
    try {
      const src = path.join(dir, 'preview.mp4')
      writeFileSync(src, Buffer.alloc(1234, 7))
      const sends: unknown[] = []
      const fakeClient = {
        send: async (cmd: unknown) => {
          sends.push(cmd)
          // 替身要消费完 Body 流（读完关闭），否则测试删临时目录后流才打开 → ENOENT 噪声
          if (cmd instanceof PutObjectCommand) { for await (const _ of cmd.input.Body as AsyncIterable<unknown>) { /* drain */ } }
          if (cmd instanceof HeadObjectCommand) return { ContentLength: 1234 }
          return {}
        },
      } as unknown as S3Client
      const storage = new ZosStorage(config, fakeClient)
      await storage.putFile('k/1.preview.mp4', src, 'video/mp4')
      expect(sends).toHaveLength(2)
      expect(sends[0]).toBeInstanceOf(PutObjectCommand)
      expect(sends[1]).toBeInstanceOf(HeadObjectCommand)
      const put = (sends[0] as PutObjectCommand).input as { Bucket: string; Key: string; ContentType: string; ContentLength: number; Body: unknown }
      expect(put).toMatchObject({ Bucket: 'aftersales-test', Key: 'k/1.preview.mp4', ContentType: 'video/mp4', ContentLength: 1234 })
      expect(put.Body).toBeTruthy()
      expect((sends[1] as HeadObjectCommand).input).toMatchObject({ Bucket: 'aftersales-test', Key: 'k/1.preview.mp4' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('putFile：桶里字节数与本地不一致 ⇒ 抛（上传被截断不能静默成功）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aftersales-storage-'))
    try {
      const src = path.join(dir, 'preview.mp4')
      writeFileSync(src, Buffer.alloc(100, 1))
      const fakeClient = {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutObjectCommand) { for await (const _ of cmd.input.Body as AsyncIterable<unknown>) { /* drain */ } }
          return cmd instanceof HeadObjectCommand ? { ContentLength: 99 } : {}
        },
      } as unknown as S3Client
      const storage = new ZosStorage(config, fakeClient)
      await expect(storage.putFile('k/1.preview.mp4', src, 'video/mp4')).rejects.toThrow(/上传校验失败/)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
