export const configureArgs = () => {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  if (options.includes('--no-color')) {
    process.env.NO_COLOR = '1';
    args.splice(0, options.length, ...options.filter(arg => arg !== '--no-color'));
  }
  const libkrun = args[0] === '--libkrun';
  if (libkrun || args[0] === '--unkernel' || args[0] === 'unkernel') args.shift();
  process.argv.splice(2, process.argv.length - 2, ...args);
  if (libkrun) process.argv[1] += ' --libkrun';
  return libkrun;
};
