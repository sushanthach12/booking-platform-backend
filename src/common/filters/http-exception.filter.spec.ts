import { ArgumentsHost, BadRequestException } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';

function makeHost() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ method: 'POST', url: '/api/v1/payouts/accounts' }),
    }),
  } as unknown as ArgumentsHost;
  const body = () => json.mock.calls[0][0] as { message: string };
  return { host, status, body };
}

describe('HttpExceptionFilter', () => {
  const filter = new HttpExceptionFilter();

  it('never sends an unexpected error message to the client', () => {
    const { host, status, body } = makeHost();

    filter.catch(
      new Error('error:1E08010C:DECODER routines::unsupported'),
      host,
    );

    expect(status).toHaveBeenCalledWith(500);
    expect(body().message).not.toMatch(/decoder|unsupported/i);
    expect(body().message).toMatch(/try again/i);
  });

  it('still passes HTTP exception messages through', () => {
    const { host, status, body } = makeHost();

    filter.catch(new BadRequestException('Check the IFSC code'), host);

    expect(status).toHaveBeenCalledWith(400);
    expect(body().message).toBe('Check the IFSC code');
  });
});
