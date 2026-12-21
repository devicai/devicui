import type { DevicUploadFile, NativeFileDescriptor } from '../api/types';

/** A React Native `{ uri, name, type }` descriptor rather than a `Blob`. */
export function isNativeFile(file: DevicUploadFile): file is NativeFileDescriptor {
  return (
    !!file &&
    typeof file === 'object' &&
    typeof (file as NativeFileDescriptor).uri === 'string' &&
    !(typeof Blob !== 'undefined' && file instanceof Blob)
  );
}

/** The name and MIME type to show for a file before it is uploaded. */
export function describeUpload(
  file: DevicUploadFile,
  fallbackName = 'file',
): { name: string; type: string } {
  const named = file as { name?: unknown; type?: unknown };
  return {
    name: typeof named.name === 'string' && named.name ? named.name : fallbackName,
    type: typeof named.type === 'string' ? named.type : '',
  };
}

/**
 * Add a file to a multipart body without reading it: a `Blob`/`File` goes in
 * as it is, and a React Native descriptor is handed to its `FormData`, which
 * streams the `uri` itself. `name` overrides the file's own name.
 */
export function appendUpload(
  formData: FormData,
  field: string,
  file: DevicUploadFile,
  name?: string,
): void {
  if (isNativeFile(file)) {
    // React Native's FormData reads `{ uri, name, type }` parts; the DOM
    // typings only know Blob and string.
    formData.append(field, (name ? { ...file, name } : file) as unknown as Blob);
    return;
  }
  const ownName = (file as { name?: unknown }).name;
  const resolved = name || (typeof ownName === 'string' && ownName) || undefined;
  if (resolved) formData.append(field, file, resolved);
  else formData.append(field, file);
}
