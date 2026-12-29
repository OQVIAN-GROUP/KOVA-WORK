/** Remove a flat, edge-connected background from an image in place. */
export function removeImageBackground(image: ImageData): void {
  const { width, height, data } = image;
  const unsupported = () => new Error('Background removal needs a flat, contrasting background around the image edges.');
  if (width < 3 || height < 3) throw unsupported();

  const corners = [0, width - 1, (height - 1) * width, width * height - 1];
  const color = [0, 1, 2].map(channel =>
    corners.reduce((sum, pixel) => sum + data[pixel * 4 + channel], 0) / corners.length,
  );
  const matches = (pixel: number) => {
    const offset = pixel * 4;
    return data[offset + 3] >= 240 &&
      Math.abs(data[offset] - color[0]) <= 30 &&
      Math.abs(data[offset + 1] - color[1]) <= 30 &&
      Math.abs(data[offset + 2] - color[2]) <= 30;
  };
  if (!corners.every(matches)) throw unsupported();

  const seen = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let end = 0;
  const visit = (pixel: number) => {
    if (seen[pixel]) return;
    seen[pixel] = 1;
    if (matches(pixel)) queue[end++] = pixel;
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  for (let start = 0; start < end; start++) {
    const pixel = queue[start];
    const x = pixel % width;
    if (x > 0) visit(pixel - 1);
    if (x < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < width * (height - 1)) visit(pixel + width);
  }
  // Reject near-uniform images before changing any pixels.
  if (end > width * height * 0.9) throw unsupported();
  for (let i = 0; i < end; i++) data[queue[i] * 4 + 3] = 0;
}
