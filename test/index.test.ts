import {foo} from '@cto.af/tasks';
import {test} from 'qunit';

test('foo returns 2', assert => {
  assert.strictEqual(foo(), 2);
});
