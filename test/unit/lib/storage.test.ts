import { describe, it, expect, vi, beforeEach } from 'vitest'

const sendMock = vi.fn()
const s3ClientMock = vi.fn(function () {
  return { send: sendMock }
})
const putObjectMock = vi.fn(function (input: unknown) {
  return { __type: 'PutObjectCommand', input }
})
const deleteObjectMock = vi.fn(function (input: unknown) {
  return { __type: 'DeleteObjectCommand', input }
})
const getSignedUrlMock = vi.fn(async () => 'https://signed.example.com/upload')

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: s3ClientMock,
  PutObjectCommand: putObjectMock,
  DeleteObjectCommand: deleteObjectMock,
}))

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: getSignedUrlMock,
}))

describe('src/lib/storage.ts', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.env = {
      ...originalEnv,
      S3_ENDPOINT: 'https://storage.example.railway.app',
      S3_REGION: 'auto',
      S3_BUCKET: 'sree-vaishnaves',
      S3_ACCESS_KEY_ID: 'test-key-id',
      S3_SECRET_ACCESS_KEY: 'test-secret-key',
    }
    delete process.env.S3_PUBLIC_URL
  })

  it('throws when required S3 environment variables are missing on use', async () => {
    delete process.env.S3_ENDPOINT
    const storage = await import('@/lib/storage')

    await expect(
      storage.uploadObject('menu/dosa.jpg', Buffer.from('abc'), 'image/jpeg')
    ).rejects.toThrow('[storage] S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required')
  })

  it('uploads an object with forcePathStyle client and normalized key', async () => {
    sendMock.mockResolvedValueOnce({})
    const storage = await import('@/lib/storage')
    const body = Buffer.from('image-bytes')

    await storage.uploadObject('/menu/dosa.jpg', body, 'image/jpeg')

    expect(s3ClientMock).toHaveBeenCalledWith({
      endpoint: 'https://storage.example.railway.app',
      region: 'auto',
      credentials: {
        accessKeyId: 'test-key-id',
        secretAccessKey: 'test-secret-key',
      },
      forcePathStyle: true,
    })
    expect(putObjectMock).toHaveBeenCalledWith({
      Bucket: 'sree-vaishnaves',
      Key: 'menu/dosa.jpg',
      Body: body,
      ContentType: 'image/jpeg',
    })
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('deletes an object using DeleteObjectCommand', async () => {
    sendMock.mockResolvedValueOnce({})
    const storage = await import('@/lib/storage')

    await storage.deleteObject('menu/dosa.jpg')

    expect(deleteObjectMock).toHaveBeenCalledWith({
      Bucket: 'sree-vaishnaves',
      Key: 'menu/dosa.jpg',
    })
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('returns public URL when S3_PUBLIC_URL is set', async () => {
    process.env.S3_PUBLIC_URL = 'https://cdn.example.railway.app/'
    const storage = await import('@/lib/storage')

    expect(storage.getObjectUrl('/menu/idli.png')).toBe(
      'https://cdn.example.railway.app/menu/idli.png'
    )
  })

  it('falls back to endpoint/bucket/key when S3_PUBLIC_URL is unset', async () => {
    const storage = await import('@/lib/storage')

    expect(storage.getObjectUrl('menu/idli.png')).toBe(
      'https://storage.example.railway.app/sree-vaishnaves/menu/idli.png'
    )
  })

  it('generates a presigned upload URL with default and custom expiry', async () => {
    const storage = await import('@/lib/storage')

    const url = await storage.getSignedUploadUrl('receipts/123.pdf', 600)

    expect(url).toBe('https://signed.example.com/upload')
    expect(putObjectMock).toHaveBeenCalledWith({
      Bucket: 'sree-vaishnaves',
      Key: 'receipts/123.pdf',
    })
    expect(getSignedUrlMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { expiresIn: 600 }
    )
  })

  it('defaults region to auto when S3_REGION is unset', async () => {
    delete process.env.S3_REGION
    sendMock.mockResolvedValueOnce({})
    const storage = await import('@/lib/storage')

    await storage.deleteObject('menu/old.png')

    expect(s3ClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'auto' })
    )
  })
})
