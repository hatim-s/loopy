type Change = { path: string; contents: string };

export default function change({ file }: { file: Change }) {
  return file;
}
