/**
 * 站内文件 → blob URL（UserAvatar / 租户 Logo 等「相对路径图片」的统一取数）。
 *
 * logoUrl / avatarUrl 存的是站内下载相对路径，裸 `<img src>` 不带鉴权头必 401，
 * 必须经 downloadBlob（带票据）转 blob。queryKey 用独立前缀，避免与头像缓存互踩。
 */
import { fileApi } from '@/shared/api/file';
import { useQuery } from '@tanstack/react-query';

export function useFileBlobUrl(url?: string | null): string | undefined {
  const fileId = url?.match(/\/files\/([^/]+)\/download/)?.[1];
  const { data: blobUrl } = useQuery({
    queryKey: ['file-blob', fileId],
    enabled: Boolean(fileId),
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const blob = await fileApi.downloadBlob(fileId!);
      return URL.createObjectURL(blob);
    },
  });
  return blobUrl;
}
